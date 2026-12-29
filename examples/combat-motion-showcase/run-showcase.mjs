#!/usr/bin/env node
/**
 * pilot2d MIT Combat Motion Showcase — end-to-end zero-dependency runner.
 *
 * Usage:
 *   node examples/combat-motion-showcase/run-showcase.mjs --out <dir> [--second-character] [--vm] [--json]
 *
 * Steps:
 *   1. spriteGenMs: Synthesize original Hero A (long-blade ronin), Hero B (polearm lancer),
 *      and #8FA69A sage-green white-scarf cutout PNGs.
 *   2. pilot2dBuildMs: Run REAL pilot2d CLI commands:
 *        - asset prep --matte flood --key-color #8FA69A --feather 18 + aesthetic audit
 *        - anim build BEFORE (tight-bbox, no smear) vs AFTER (preserve-cell + autoSmear + remapIndices)
 *        - validate anim-rig-report + aesthetic audit
 *        - compose before-after-slash-compare.png (+ lancer-before-after-compare.png if --second-character)
 *   3. godotPreflightMs: Scaffold standalone Godot 4.8 project importing hero.tres, hero-frame-data.json,
 *      Pilot2DActionFSM, Pilot2DMotionJuice2D, Pilot2DSlashArc2D, and run `pilot2d verify --preflight-only`.
 *   4. vmVerifyMs (optional --vm): Capture live 16-frame annotated action-filmstrip.png via Lima Linux VM
 *      (zero local macOS GUI Godot!).
 *
 * Writes `<out>/showcase-metrics.json` with separate timings and ZERO host home paths.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertNoNullByte,
  Pilot2DError,
  resolveContainedPath,
  spawnFileCapture,
} from '../../src/security/safe-io.mjs';
import {
  createImage,
  decodePng,
  drawLine,
  drawText,
  encodePng,
  fillRect,
  strokeRect,
} from '../../src/imaging/png.mjs';
import { composeBeforeAfterApng } from '../../src/imaging/apng.mjs';
import { findChromeBinary } from '../../src/export/web-smoke.mjs';
import { naturalCompareNames } from '../../src/asset/anim.mjs';
import { generateDemoSprites } from './generate-demo-sprites.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const PILOT2D_BIN = path.join(REPO_ROOT, 'bin/pilot2d.mjs');

function redactPaths(text) {
  const home = os.homedir();
  let out = String(text ?? '');
  if (home && home.length > 1) {
    out = out.replaceAll(home, '<redacted>');
  }
  return out
    .replaceAll(/\/(?:Users|home|private\/var\/folders|var\/folders)\/[^\s"'<>|]+/gi, '<host-path>')
    .replaceAll(/[A-Za-z]:\\[^\s"'<>|]+/g, '<host-path>');
}

function runPilot2d(args, { cwd = REPO_ROOT, env = process.env, allowFail = false } = {}) {
  const cleanEnv = { ...env };
  delete cleanEnv.PILOT2D_ALLOW_LOCAL_GUI;
  const res = spawnFileCapture(process.execPath, [PILOT2D_BIN, ...args], {
    cwd,
    env: cleanEnv,
    timeout: 240_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (!allowFail && res.status !== 0) {
    const detail = redactPaths((res.stderr || res.stdout || '').trim()).slice(0, 800);
    throw new Error(`pilot2d ${args.slice(0, 3).join(' ')} exited ${res.status}: ${detail}`);
  }
  return res;
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Extract each cell frame from a horizontal strip spritesheet PNG.
 */
function sliceHorizontalSheet(sheetImg, frameCount, cellW, cellH) {
  const frames = [];
  for (let i = 0; i < frameCount; i += 1) {
    const f = createImage(cellW, cellH, [0, 0, 0, 0]);
    const sx0 = i * cellW;
    for (let y = 0; y < cellH; y += 1) {
      for (let x = 0; x < cellW; x += 1) {
        const sx = sx0 + x;
        if (sx >= sheetImg.width) continue;
        const si = (y * sheetImg.width + sx) * 4;
        const di = (y * cellW + x) * 4;
        f.data[di] = sheetImg.data[si];
        f.data[di + 1] = sheetImg.data[si + 1];
        f.data[di + 2] = sheetImg.data[si + 2];
        f.data[di + 3] = sheetImg.data[si + 3];
      }
    }
    frames.push(f);
  }
  return frames;
}

/**
 * Measure grounded boot anchor X strictly over the bottom 18% of opaque character rows
 * (eliminates cape/torso/weapon pollution so AFTER stays cleanly anchored).
 */
function measureBootAnchorX(frameImg) {
  const { width, height, data } = frameImg;
  let minY = height;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3] >= 120) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxY < minY) return width * 0.5;
  const bandStart = Math.floor(minY + (maxY - minY) * 0.82);
  let sumX = 0;
  let count = 0;
  for (let y = bandStart; y <= maxY; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3] >= 120) {
        sumX += x + 0.5;
        count += 1;
      }
    }
  }
  return count > 0 ? sumX / count : width * 0.5;
}

function measureSeriesMaxDriftX(frames) {
  if (frames.length === 0) return { anchors: [], maxDriftX: 0, baselineX: 0 };
  const anchors = frames.map((f) => measureBootAnchorX(f));
  const baselineX = anchors[0];
  let maxDriftX = 0;
  for (let i = 1; i < anchors.length; i += 1) {
    const d = Math.abs(anchors[i] - anchors[0]);
    if (d > maxDriftX) maxDriftX = d;
  }
  return {
    anchors: anchors.map((a) => Number(a.toFixed(1))),
    baselineX: Number(baselineX.toFixed(1)),
    maxDriftX: Number(maxDriftX.toFixed(1)),
  };
}

function drawDashedVertical(img, x, y0, y1, color, dashLen = 6, gapLen = 4) {
  const ix = Math.round(x);
  for (let y = y0; y <= y1; y += 1) {
    if (((y - y0) % (dashLen + gapLen)) < dashLen) {
      drawLine(img, ix, y, ix, y, color);
    }
  }
}

function blitScaledNearest(dst, src, destX, destY, dstW, dstH) {
  const xRatio = src.width / dstW;
  const yRatio = src.height / dstH;
  for (let dy = 0; dy < dstH; dy += 1) {
    const sy = Math.min(src.height - 1, Math.floor(dy * yRatio));
    for (let dx = 0; dx < dstW; dx += 1) {
      const sx = Math.min(src.width - 1, Math.floor(dx * xRatio));
      const si = (sy * src.width + sx) * 4;
      const sa = src.data[si + 3] / 255;
      if (sa <= 0) continue;
      const px = destX + dx;
      const py = destY + dy;
      if (px < 0 || py < 0 || px >= dst.width || py >= dst.height) continue;
      const di = (py * dst.width + px) * 4;
      const da = dst.data[di + 3] / 255;
      const outA = sa + da * (1 - sa);
      if (outA <= 0) continue;
      dst.data[di] = Math.round((src.data[si] * sa + dst.data[di] * da * (1 - sa)) / outA);
      dst.data[di + 1] = Math.round((src.data[si + 1] * sa + dst.data[di + 1] * da * (1 - sa)) / outA);
      dst.data[di + 2] = Math.round((src.data[si + 2] * sa + dst.data[di + 2] * da * (1 - sa)) / outA);
      dst.data[di + 3] = Math.round(outA * 255);
    }
  }
}

/**
 * Compose a crisp publication-grade side-by-side Before/After comparison sheet.
 */
function composeBeforeAfterCompare({
  title,
  subtitle,
  beforeFrames,
  beforeDrift,
  afterFrames,
  afterDrift,
  smearIndices,
  inbetweenIndices,
  hitFlashFrame,
  matteHaloPct,
  beforeLabel = 'BEFORE: TIGHT-BBOX (NO SMEAR)',
  afterLabel = 'AFTER: PRESERVE-CELL + AUTO-SMEAR + .TRES',
}) {
  const maxCols = Math.max(beforeFrames.length, afterFrames.length + (hitFlashFrame ? 1 : 0));
  const tileW = 200;
  const tileH = 200;
  const pad = 16;
  const headerH = 74;
  const rowBannerH = 34;
  const footerH = 40;
  const labelH = 24;

  const sheetW = pad + maxCols * (tileW + pad);
  const rowBlockH = rowBannerH + tileH + labelH + pad;
  const sheetH = headerH + pad + rowBlockH * 2 + footerH;

  const sheet = createImage(sheetW, sheetH, [15, 18, 25, 255]);
  // Top header bar
  fillRect(sheet, 0, 0, sheetW, headerH, [10, 12, 18, 255]);
  fillRect(sheet, 0, headerH - 2, sheetW, 2, [68, 178, 232, 255]);
  drawText(sheet, title, pad, 16, [238, 242, 250, 255], 3);
  drawText(sheet, subtitle, pad, 46, [156, 172, 198, 255], 2);

  const reduction = afterDrift.maxDriftX > 0.05
    ? `${(beforeDrift.maxDriftX / afterDrift.maxDriftX).toFixed(1)}X`
    : 'INF';

  const drawRow = (yTop, isAfter, frames, drift) => {
    const bannerCol = isAfter ? [20, 56, 36, 255] : [68, 24, 28, 255];
    const borderCol = isAfter ? [88, 214, 126, 255] : [238, 86, 86, 255];
    const textCol = isAfter ? [146, 244, 168, 255] : [255, 164, 164, 255];
    fillRect(sheet, pad, yTop, sheetW - pad * 2, rowBannerH, bannerCol);
    strokeRect(sheet, pad, yTop, sheetW - pad * 2, rowBannerH, borderCol, 1);
    const label = isAfter
      ? `${afterLabel}  |  BOOT DRIFT: ${drift.maxDriftX.toFixed(1)}PX`
      : `${beforeLabel}  |  BOOT DRIFT: ${drift.maxDriftX.toFixed(1)}PX`;
    drawText(sheet, label, pad + 12, yTop + 10, textCol, 2);

    const tileTop = yTop + rowBannerH + 4;
    const totalShown = isAfter && hitFlashFrame ? frames.length + 1 : frames.length;
    const cellBoxW = tileW;

    for (let i = 0; i < totalShown; i += 1) {
      const x = pad + i * (cellBoxW + pad);
      const isFlashTile = isAfter && hitFlashFrame && i === frames.length;
      const frame = isFlashTile ? hitFlashFrame : frames[i];

      // Subtle dark checkerboard/grid tile surface
      fillRect(sheet, x, tileTop, cellBoxW, tileH, [24, 28, 38, 255]);
      // Subtle floor plane line
      const floorLineY = tileTop + Math.round((232 / 256) * tileH);
      fillRect(sheet, x + 6, floorLineY, cellBoxW - 12, 1, [74, 86, 108, 255]);

      // Target anchor line (frame 0 baseline for row)
      const anchorNorm = drift.baselineX / frame.width;
      const anchorScreenX = x + Math.round(anchorNorm * cellBoxW);
      drawDashedVertical(sheet, anchorScreenX, tileTop + 12, floorLineY, isAfter ? [72, 198, 122, 180] : [232, 92, 92, 160]);

      blitScaledNearest(sheet, frame, x, tileTop, cellBoxW, tileH);

      // Draw actual measured boot anchor tick + drift arrow for key frames
      let tag = '';
      let tagColor = [192, 204, 222, 255];
      if (isFlashTile) {
        tag = 'HIT-FLASH';
        tagColor = [242, 246, 255, 255];
      } else {
        const curAnchorX = x + Math.round((drift.anchors[i] / frame.width) * cellBoxW);
        const dx = drift.anchors[i] - drift.baselineX;
        if (Math.abs(dx) >= 2.0) {
          drawLine(sheet, anchorScreenX, floorLineY + 2, curAnchorX, floorLineY + 2, [255, 92, 92, 255]);
          fillRect(sheet, curAnchorX - 2, floorLineY - 2, 5, 6, [255, 92, 92, 255]);
        } else {
          fillRect(sheet, curAnchorX - 2, floorLineY - 2, 5, 6, [92, 224, 132, 255]);
        }
        const isSmear = isAfter && smearIndices.includes(i);
        const isInb = isAfter && inbetweenIndices.includes(i);
        if (isSmear) {
          tag = `F${i} SMEAR`;
          tagColor = [104, 224, 255, 255];
        } else if (isInb) {
          tag = `F${i} INB`;
          tagColor = [164, 208, 255, 255];
        } else {
          tag = `F${i} DX=${dx >= 0 ? '+' : ''}${dx.toFixed(0)}PX`;
          tagColor = Math.abs(dx) >= 4 ? [255, 132, 132, 255] : [132, 232, 156, 255];
        }
      }

      const tileBorder = isFlashTile
        ? [235, 242, 255, 255]
        : isAfter && smearIndices.includes(i)
          ? [88, 212, 255, 255]
          : [56, 66, 86, 255];
      strokeRect(sheet, x, tileTop, cellBoxW, tileH, tileBorder, 1);

      fillRect(sheet, x, tileTop + tileH, cellBoxW, labelH, [18, 22, 30, 255]);
      drawText(sheet, tag, x + 8, tileTop + tileH + 7, tagColor, 1);
    }
  };

  drawRow(headerH + pad, false, beforeFrames, beforeDrift);
  drawRow(headerH + pad + rowBlockH, true, afterFrames, afterDrift);

  // Footer summary strip
  const fy = sheetH - footerH;
  fillRect(sheet, 0, fy, sheetW, footerH, [10, 12, 18, 255]);
  const mattePart = matteHaloPct !== undefined && matteHaloPct !== null ? `  |  MATTE HALO=${matteHaloPct}%` : '';
  drawText(
    sheet,
    `DRIFT REDUCTION: ${beforeDrift.maxDriftX.toFixed(1)}PX -> ${afterDrift.maxDriftX.toFixed(1)}PX (${reduction})  |  OUTPUT: EDITABLE GODOT 4 .TRES${mattePart}`,
    pad,
    fy + 13,
    [142, 232, 166, 255],
    2,
  );
  return sheet;
}

function writeShowcaseArtBible(outPath) {
  const artBible = {
    $schema: 'pilot2d://schemas/art-bible/v1',
    project: 'combat-motion-showcase',
    style: 'ink-cel-action',
    resolution: { width: 1280, height: 720 },
    colorMode: 'monochrome-accent',
    baseTones: {
      dark: '#10131C',
      midDark: '#2A3348',
      midLight: '#B8C2D2',
      light: '#F2EDE4',
    },
    accents: [
      {
        id: 'crimson_haori',
        hex: '#B6323E',
        secondaryHex: '#E45C62',
        hueRangeDeg: [340, 20],
        role: 'character_cloak',
        maxFrameCoveragePct: 24,
      },
      {
        id: 'blade_cyan',
        hex: '#48D0FF',
        secondaryHex: '#EBF8FF',
        hueRangeDeg: [180, 220],
        role: 'slash_vfx',
        maxFrameCoveragePct: 20,
      },
      {
        id: 'bronze_trim',
        hex: '#D69C38',
        secondaryHex: '#F8CE6C',
        hueRangeDeg: [28, 56],
        role: 'parry_accent',
        maxFrameCoveragePct: 16,
      },
    ],
    paletteGate: {
      maxDeltaE: 24,
      minCompliantPixelRatio: 0.78,
      forbiddenUnauthorizedChromaMaxPct: 12.0,
    },
    valueHierarchy: {
      backgroundLumaRange: [0.03, 0.45],
      interactiveRoiMinContrastRatio: 3.0,
      uiTextMinContrastRatio: 6.0,
    },
    normalMapDefaults: {
      convention: 'opengl',
      sdfBevelPx: 6,
      microReliefWeight: 0.35,
    },
  };
  fs.writeFileSync(outPath, JSON.stringify(artBible, null, 2) + '\n', 'utf8');
}

function writeLancerRig(outPath, alignMode, withSmear) {
  const thrust = {
    input: 'lancer/thrust',
    fps: withSmear ? 14 : 12,
    loop: false,
    role: 'attack',
    ...(withSmear
      ? {
          autoHitFlash: true,
          autoSmear: {
            enabled: true,
            insertAfterFrame: 1,
            direction: 'right',
            streakPx: 24,
            trailAlpha: 0.65,
            arcTint: '#FFD266',
            emitInbetween: true,
            remapIndices: true,
          },
        }
      : {}),
    phases: {
      windupFrames: [0],
      activeFrames: [1, 2],
      recoveryFrames: [3],
    },
    cancelWindows: [
      { fromFrame: 2, toFrame: 3, allowActions: ['guard', 'run'] },
    ],
    hitboxes: [
      { frame: 2, rect: [128, 90, 120, 74], damage: 32, knockback: [220, -20], hitstopFrames: 4 },
    ],
    hitstopFrames: 4,
  };
  const rig = {
    $schema: 'pilot2d://schemas/anim-rig/v1',
    name: 'lancer',
    resRoot: 'res://assets/sprites',
    pivot: 'bottom-center',
    alignMode,
    padding: 4,
    clips: {
      idle: { input: 'lancer/idle', fps: 6, loop: true, role: 'idle' },
      run: { input: 'lancer/run', fps: 12, loop: true, role: 'locomotion' },
      thrust,
      guard: { input: 'lancer/guard', fps: 10, loop: false, role: 'defense', ...(withSmear ? { autoHitFlash: true } : {}) },
    },
  };
  fs.writeFileSync(outPath, JSON.stringify(rig, null, 2) + '\n', 'utf8');
}

function buildGodotShowcaseProject({ projDir, heroAfterDir }) {
  const spritesDst = path.join(projDir, 'assets', 'sprites');
  fs.mkdirSync(spritesDst, { recursive: true });
  for (const name of fs.readdirSync(heroAfterDir)) {
    if (name.endsWith('.tres') || name.endsWith('.json') || name.endsWith('.png')) {
      fs.copyFileSync(path.join(heroAfterDir, name), path.join(spritesDst, name));
    }
  }

  // Write minimal playable stylized dusk dojo scene importing generated hero.tres
  const mainTscn = `[gd_scene load_steps=2 format=3]

[ext_resource type="Script" path="res://scripts/main.gd" id="1"]

[node name="CombatShowcase" type="Node2D"]
script = ExtResource("1")
`;
  fs.writeFileSync(path.join(projDir, 'scenes', 'main.tscn'), mainTscn, 'utf8');

  const mainGd = `extends Node2D

const ActionFSM = preload("res://scripts/pilot2d_feel/action_fsm.gd")
const MotionJuice2D = preload("res://scripts/pilot2d_feel/motion_juice_2d.gd")
const SlashArc2D = preload("res://scripts/pilot2d_feel/slash_arc_2d.gd")

const FRAMES_PATH := "res://assets/sprites/hero.tres"
const FRAME_DATA_PATH := "res://assets/sprites/hero-frame-data.json"
const GROUND_Y := 560.0
const MOVE_SPEED := 280.0

var fsm: ActionFSM
var juice: MotionJuice2D
var slash_arc: SlashArc2D
var hero_pivot: Node2D
var sprite: AnimatedSprite2D
var dummy_pos := Vector2(740.0, GROUND_Y)
var dummy_flash := 0.0
var hero_pos := Vector2(460.0, GROUND_Y)
var hero_facing := 1.0
var hero_vx := 0.0
var last_hit_frame := -1
var hit_count := 0
var parry_count := 0
var hud_label: Label
var key_d_held := false
var key_a_held := false

func _ready() -> void:
	fsm = ActionFSM.new()
	fsm.name = "HeroFSM"
	fsm.auto_physics_process = false
	add_child(fsm)
	fsm.load_frame_data(FRAME_DATA_PATH)
	fsm.phase_changed.connect(_on_phase_changed)
	fsm.hitbox_active.connect(_on_hitbox_active)

	hero_pivot = Node2D.new()
	hero_pivot.name = "HeroPivot"
	hero_pivot.position = hero_pos
	add_child(hero_pivot)

	var frames: SpriteFrames = load(FRAMES_PATH)
	sprite = AnimatedSprite2D.new()
	sprite.name = "HeroSprite"
	sprite.sprite_frames = frames
	sprite.centered = true
	sprite.scale = Vector2(1.45, 1.45)
	sprite.texture_filter = CanvasItem.TEXTURE_FILTER_LINEAR
	if frames != null and frames.has_animation("idle") and frames.get_frame_count("idle") > 0:
		var tex := frames.get_frame_texture("idle", 0)
		sprite.offset = Vector2(0.0, -float(tex.get_height()) * 0.5 + 4.0)
	else:
		sprite.offset = Vector2(0.0, -90.0)
	hero_pivot.add_child(sprite)

	juice = MotionJuice2D.new()
	juice.name = "HeroJuice"
	juice.foot_anchor_height_px = 0.0
	add_child(juice)
	juice.bind(sprite)

	slash_arc = SlashArc2D.new()
	slash_arc.name = "SlashArc"
	slash_arc.z_index = 5
	add_child(slash_arc)

	hud_label = Label.new()
	hud_label.position = Vector2(36.0, 26.0)
	hud_label.add_theme_font_size_override("font_size", 20)
	hud_label.add_theme_color_override("font_color", Color(0.92, 0.95, 1.0, 0.96))
	hud_label.text = "PILOT2D COMBAT SHOWCASE  |  A/D MOVE   J SLASH   K PARRY"
	add_child(hud_label)

	fsm.play_clip("idle", true)
	_sync_sprite()

	if has_node("/root/Pilot2DRunner"):
		var runner := get_node("/root/Pilot2DRunner")
		runner.register_scene_router(_on_route)
		runner.register_state_probe(_on_state_probe)
		runner.register_action_probe(_on_action_probe)

func _on_route(_scene_id: String, _seed: int, _ctx: Dictionary) -> void:
	hero_pos = Vector2(460.0, GROUND_Y)
	hero_vx = 0.0
	hero_facing = 1.0
	hit_count = 0
	parry_count = 0
	last_hit_frame = -1
	fsm.play_clip("idle", true)
	_sync_sprite()

func _unhandled_input(event: InputEvent) -> void:
	if event is InputEventKey:
		var kc: Key = event.keycode if event.keycode != KEY_NONE else event.physical_keycode
		if kc == KEY_D or kc == KEY_RIGHT:
			key_d_held = event.pressed
		elif kc == KEY_A or kc == KEY_LEFT:
			key_a_held = event.pressed
		elif event.pressed and not event.echo:
			if kc == KEY_J:
				if fsm.request_action("slash"):
					juice.trigger_squash(Vector2(1.16, 0.88))
					juice.spawn_afterimage(Color(0.35, 0.82, 1.0, 0.45), 0.18)
			elif kc == KEY_K:
				if fsm.request_action("parry"):
					parry_count += 1
					juice.trigger_squash(Vector2(0.90, 1.12))
					slash_arc.trigger_parry_burst(
						hero_pos + Vector2(hero_facing * 44.0, -148.0),
						Color(1.0, 0.90, 0.56, 1.0),
						0.26,
						58.0
					)

func _physics_process(delta: float) -> void:
	var dir := 0.0
	if key_d_held or Input.is_key_pressed(KEY_D):
		dir += 1.0
	if key_a_held or Input.is_key_pressed(KEY_A):
		dir -= 1.0

	var clip := fsm.get_current_clip()
	if clip == "idle" or clip == "run":
		hero_vx = dir * MOVE_SPEED
		if absf(dir) > 0.01:
			hero_facing = signf(dir)
			hero_pos.x = clampf(hero_pos.x + hero_vx * delta, 180.0, dummy_pos.x - 108.0)
			if clip != "run":
				fsm.play_clip("run", true)
		else:
			if clip != "idle":
				fsm.play_clip("idle", true)
	else:
		hero_vx = move_toward(hero_vx, 0.0, 900.0 * delta)
		if clip == "slash" and fsm.get_current_phase() == ActionFSM.PHASE_ACTIVE:
			hero_pos.x = clampf(hero_pos.x + hero_facing * 110.0 * delta, 180.0, dummy_pos.x - 108.0)

	fsm.step_physics(delta)
	juice.update_locomotion(Vector2(hero_vx, 0.0), true, delta)
	dummy_flash = maxf(0.0, dummy_flash - delta * 5.0)
	_sync_sprite()
	queue_redraw()

func _on_phase_changed(clip_name: String, phase: String, _frame: int) -> void:
	if clip_name == "slash" and phase == ActionFSM.PHASE_ACTIVE:
		slash_arc.trigger_slash({
			"radius": 112.0,
			"thickness": 26.0,
			"start_angle": -1.3,
			"end_angle": 0.95,
			"facing": hero_facing,
			"duration_sec": 0.24,
			"core_color": Color(0.94, 0.98, 1.0, 0.96),
			"edge_color": Color(0.28, 0.80, 1.0, 0.82),
			"offset": hero_pos + Vector2(hero_facing * 20.0, -148.0),
		})
		juice.spawn_afterimage(Color(0.32, 0.84, 1.0, 0.42), 0.16)

func _on_hitbox_active(clip_name: String, frame: int, hitboxes: Array) -> void:
	if clip_name != "slash" or frame == last_hit_frame:
		return
	last_hit_frame = frame
	for hb in hitboxes:
		var world_r := _hitbox_to_world_rect(hb.get("rect", [0, 0, 0, 0]))
		var dummy_r := Rect2(dummy_pos.x - 42.0, dummy_pos.y - 210.0, 84.0, 210.0)
		if world_r.intersects(dummy_r):
			dummy_flash = 1.0
			hit_count += 1
			juice.trigger_hit_flash(0.06)

func _hitbox_to_world_rect(raw_rect: Array) -> Rect2:
	if raw_rect.size() != 4:
		return Rect2()
	var rx := float(raw_rect[0]) - 128.0
	var ry := float(raw_rect[1]) - 232.0
	var rw := float(raw_rect[2])
	var rh := float(raw_rect[3])
	var sc := 1.45
	var wx := hero_pos.x + (rx * sc if hero_facing >= 0.0 else -(rx + rw) * sc)
	return Rect2(wx, hero_pos.y + ry * sc, rw * sc, rh * sc)

func _sync_sprite() -> void:
	if sprite == null or hero_pivot == null:
		return
	hero_pivot.position = hero_pos
	sprite.flip_h = hero_facing < 0.0
	var clip := fsm.get_current_clip()
	if sprite.sprite_frames != null and sprite.sprite_frames.has_animation(clip):
		if sprite.animation != clip:
			sprite.animation = clip
		var max_f := sprite.sprite_frames.get_frame_count(clip)
		if max_f > 0:
			sprite.frame = clampi(fsm.get_current_frame(), 0, max_f - 1)
			var tex := sprite.sprite_frames.get_frame_texture(clip, sprite.frame)
			if tex != null:
				sprite.offset = Vector2(0.0, -float(tex.get_height()) * 0.5 + 4.0)
	if hud_label != null:
		var dbg := fsm.get_debug_state()
		hud_label.text = "STATE: %s  |  CLIP: %s  |  PHASE: %s  |  FRAME: %d  |  HITS: %d  |  PARRIES: %d" % [
			str(dbg.get("state", "idle")).to_upper(),
			str(dbg.get("clip", "")).to_upper(),
			str(dbg.get("phase", "IDLE")),
			int(dbg.get("frame", 0)),
			hit_count,
			parry_count,
		]

func _on_state_probe() -> Dictionary:
	return {
		"customMetrics": {
			"heroX": snappedf(hero_pos.x, 0.1),
			"hitCount": hit_count,
			"parryCount": parry_count,
		},
		"rois": [
			{
				"id": "hero_zone",
				"rectNorm": [clampf((hero_pos.x - 105.0) / 1280.0, 0.0, 0.82), 0.42, 0.18, 0.38],
			}
		],
	}

func _on_action_probe() -> Dictionary:
	var dbg := fsm.get_debug_state()
	var rects: Array = []
	for hb in dbg.get("hitboxes", []):
		var wr := _hitbox_to_world_rect(hb.get("rect", []))
		if wr.size.x > 0.0 and wr.size.y > 0.0:
			rects.append([wr.position.x, wr.position.y, wr.size.x, wr.size.y])
	return {
		"state": str(dbg.get("state", "idle")),
		"clip": str(dbg.get("clip", "")),
		"phase": str(dbg.get("phase", "IDLE")),
		"frame": int(dbg.get("frame", 0)),
		"hitboxRects": rects,
		"centroid": [hero_pos.x, hero_pos.y - 118.0],
	}

func _draw() -> void:
	# Atmospheric layered dojo backdrop
	draw_rect(Rect2(0, 0, 1280, 720), Color(0.07, 0.09, 0.13, 1.0))
	draw_rect(Rect2(0, 0, 1280, 310), Color(0.11, 0.13, 0.20, 1.0))
	# Dusk moon halo
	draw_circle(Vector2(980, 185), 118.0, Color(0.86, 0.78, 0.64, 0.10))
	draw_circle(Vector2(980, 185), 62.0, Color(0.94, 0.88, 0.76, 0.82))
	# Distant silhouetted pillars & torii beam
	draw_rect(Rect2(120, 160, 26, 400), Color(0.05, 0.06, 0.09, 1.0))
	draw_rect(Rect2(360, 160, 26, 400), Color(0.05, 0.06, 0.09, 1.0))
	draw_rect(Rect2(90, 184, 330, 22), Color(0.45, 0.14, 0.17, 0.75))
	draw_rect(Rect2(106, 224, 298, 12), Color(0.32, 0.10, 0.13, 0.75))
	# Warm lantern glow
	draw_circle(Vector2(252, 268), 54.0, Color(0.95, 0.68, 0.28, 0.14))
	draw_rect(Rect2(240, 250, 24, 34), Color(0.94, 0.70, 0.30, 0.92))
	# Floor planks
	draw_rect(Rect2(0, GROUND_Y, 1280, 160), Color(0.10, 0.11, 0.15, 1.0))
	draw_line(Vector2(0, GROUND_Y), Vector2(1280, GROUND_Y), Color(0.32, 0.42, 0.56, 0.85), 2.5)
	for gx in range(0, 1280, 80):
		draw_line(Vector2(gx, GROUND_Y), Vector2(gx - 38, 720), Color(0.16, 0.19, 0.26, 0.55), 1.5)
	# Grounded elliptical contact shadows
	draw_set_transform(hero_pos + Vector2(0, 2), 0.0, Vector2(1.0, 0.24))
	draw_circle(Vector2.ZERO, 60.0, Color(0.02, 0.03, 0.05, 0.58))
	draw_set_transform(dummy_pos + Vector2(0, 2), 0.0, Vector2(1.0, 0.24))
	draw_circle(Vector2.ZERO, 48.0, Color(0.02, 0.03, 0.05, 0.58))
	draw_set_transform(Vector2.ZERO, 0.0, Vector2.ONE)
	# Stylized training dummy target
	var d_col := Color(0.98, 0.97, 0.95, 1.0) if dummy_flash > 0.1 else Color(0.24, 0.27, 0.35, 1.0)
	var d_trim := Color(0.92, 0.34, 0.38, 1.0)
	draw_rect(Rect2(dummy_pos.x - 10, dummy_pos.y - 190, 20, 190), Color(0.18, 0.14, 0.12, 1.0))
	draw_rect(Rect2(dummy_pos.x - 30, dummy_pos.y - 156, 60, 86), d_col)
	draw_rect(Rect2(dummy_pos.x - 32, dummy_pos.y - 122, 64, 10), d_trim)
	draw_circle(Vector2(dummy_pos.x, dummy_pos.y - 188), 26.0, d_col)
`;
  fs.writeFileSync(path.join(projDir, 'scripts', 'main.gd'), mainGd, 'utf8');

  // Update project.godot main scene
  const godotCfgPath = path.join(projDir, 'project.godot');
  const godotCfg = fs.readFileSync(godotCfgPath, 'utf8')
    .replace('run/main_scene="res://scenes/demo_stage.tscn"', 'run/main_scene="res://scenes/main.tscn"');
  fs.writeFileSync(godotCfgPath, godotCfg, 'utf8');

  // Copy replay.json + write matching showcase gate.json
  fs.copyFileSync(path.join(__dirname, 'replay.json'), path.join(projDir, 'pilot2d', 'replay.json'));
  const gate = {
    $schema: 'pilot2d://schemas/gate/v1',
    name: 'combat-motion-showcase-gate',
    runtime: {
      minAvgFps: 30,
      min1PctLowFps: 15,
      maxRuntimeErrors: 0,
      maxStartupMs: 12000,
      maxDrawCalls: 250,
    },
    visual: {
      nonBlankMinVariance: 8.0,
      paletteMinCompliantRatio: 0.5,
      maxUnauthorizedChromaPct: 30.0,
      roiMinContrastRatio: 1.5,
      timelineSwitchMinDiffRatio: 0.02,
    },
    outputs: {
      contactSheet: true,
      htmlReport: true,
      videoClipSec: 0,
    },
  };
  fs.writeFileSync(path.join(projDir, 'pilot2d', 'gate.json'), JSON.stringify(gate, null, 2) + '\n', 'utf8');
}

function escapeXml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function pngDataUri(frameImg) {
  return `data:image/png;base64,${encodePng(frameImg).toString('base64')}`;
}

/**
 * Render a publication-grade vector SVG Before/After comparison card:
 * - Modern sans-serif/monospace typography (zero 5x7 bitmap font)
 * - Balanced twin-panel layout (zero 3-column empty dead space)
 * - Ground line, anchor guide line, drift reduction & matte halo metrics
 */
function buildBeforeAfterCardSvg({
  title,
  subtitle,
  beforeFrames,
  beforeDrift,
  afterFrames,
  afterDrift,
  smearIndices,
  inbetweenIndices,
  hitFlashFrame,
  matteHaloPct,
  beforeLabel = 'BEFORE — Tight-BBox (No Smear)',
  afterLabel = 'AFTER — Preserve-Cell + Delta Smear + .tres',
}) {
  const reduction = afterDrift.maxDriftX > 0.05
    ? `${(beforeDrift.maxDriftX / afterDrift.maxDriftX).toFixed(1)}×`
    : '∞';
  const beforeCols = beforeFrames.length;
  const afterItems = afterFrames.map((img, i) => ({
    img,
    idx: i,
    isFlash: false,
    tag: smearIndices.includes(i) ? `F${i} · SMEAR` : inbetweenIndices.includes(i) ? `F${i} · INB` : `F${i}`,
    accent: smearIndices.includes(i) ? '#38BDF8' : inbetweenIndices.includes(i) ? '#818CF8' : '#4ADE80',
  }));
  if (hitFlashFrame) {
    afterItems.push({ img: hitFlashFrame, idx: afterFrames.length, isFlash: true, tag: 'HIT-FLASH', accent: '#F8FAFC' });
  }
  const afterCols = afterItems.length;

  const cardW = 1120;
  const outerPad = 32;
  const innerW = cardW - outerPad * 2;
  const headerH = 112;
  const rowHeaderH = 38;
  const tileGap = 12;
  const tileH = 176;
  const labelH = 28;
  const rowBlockH = rowHeaderH + 10 + tileH + labelH + 18;
  const footerH = 54;
  const cardH = headerH + 16 + rowBlockH * 2 + 12 + footerH;

  // Equal full-width stretch across BOTH rows so ZERO dead empty columns appear on BEFORE!
  const beforeTileW = Math.floor((innerW - tileGap * Math.max(0, beforeCols - 1)) / Math.max(1, beforeCols));
  const afterTileW = Math.floor((innerW - tileGap * Math.max(0, afterCols - 1)) / Math.max(1, afterCols));

  const renderTile = (x, y, w, h, frame, anchorBaselineX, curAnchorX, isAfter, tag, accent) => {
    const floorY = y + Math.round(h * 0.89);
    const guideX = x + Math.round((anchorBaselineX / Math.max(1, frame.width)) * w);
    const dotX = x + Math.round((curAnchorX / Math.max(1, frame.width)) * w);
    const dx = curAnchorX >= 0 ? curAnchorX - anchorBaselineX : 0;
    const isDrifting = curAnchorX >= 0 && Math.abs(dx) >= 2.0;
    const guideColor = isAfter ? '#4ADE80' : '#F87171';
    const dotColor = isDrifting ? '#F87171' : '#4ADE80';
    const dxBadge = Number.isFinite(dx) ? `${dx >= 0 ? '+' : ''}${dx.toFixed(0)}px` : '';
    const uri = pngDataUri(frame);

    return `
      <g>
        <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="#131823" stroke="${isAfter && accent === '#38BDF8' ? '#38BDF8' : '#263042'}" stroke-width="${isAfter && accent === '#38BDF8' ? '1.8' : '1'}" />
        <line x1="${x + 12}" y1="${floorY}" x2="${x + w - 12}" y2="${floorY}" stroke="#334155" stroke-width="1" />
        <line x1="${guideX}" y1="${y + 12}" x2="${guideX}" y2="${floorY}" stroke="${guideColor}" stroke-width="1.2" stroke-dasharray="4 4" opacity="0.65" />
        <image href="${uri}" x="${x + 6}" y="${y + 6}" width="${w - 12}" height="${h - 12}" preserveAspectRatio="xMidYMid meet" />
        ${isDrifting ? `<line x1="${guideX}" y1="${floorY + 3}" x2="${dotX}" y2="${floorY + 3}" stroke="#F87171" stroke-width="2" />` : ''}
        ${curAnchorX >= 0 ? `<circle cx="${dotX}" cy="${floorY}" r="3.5" fill="${dotColor}" stroke="#0B0F17" stroke-width="1" />` : ''}
        <rect x="${x}" y="${y + h + 4}" width="${w}" height="${labelH - 4}" rx="6" fill="#0F141E" />
        <text x="${x + 10}" y="${y + h + 20}" fill="${accent}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" font-weight="600">${escapeXml(tag)}</text>
        ${dxBadge && tag.indexOf('FLASH') === -1 ? `<text x="${x + w - 10}" y="${y + h + 20}" text-anchor="end" fill="${dotColor}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" font-weight="600">${escapeXml(dxBadge)}</text>` : ''}
      </g>`;
  };

  const beforeTiles = beforeFrames.map((f, i) => {
    const tx = outerPad + i * (beforeTileW + tileGap);
    const ty = headerH + 16 + rowHeaderH + 10;
    const dx = beforeDrift.anchors[i] - beforeDrift.baselineX;
    return renderTile(tx, ty, beforeTileW, tileH, f, beforeDrift.baselineX, beforeDrift.anchors[i], false, `F${i}`, Math.abs(dx) >= 2 ? '#FCA5A5' : '#CBD5E1');
  }).join('');

  const afterRowY = headerH + 16 + rowBlockH;
  const afterTiles = afterItems.map((item, i) => {
    const tx = outerPad + i * (afterTileW + tileGap);
    const ty = afterRowY + rowHeaderH + 10;
    const anchor = item.isFlash ? -1 : afterDrift.anchors[item.idx];
    return renderTile(tx, ty, afterTileW, tileH, item.img, afterDrift.baselineX, anchor, true, item.tag, item.accent);
  }).join('');

  const matteLabel = matteHaloPct !== undefined && matteHaloPct !== null ? `${matteHaloPct}%` : 'n/a';
  const fy = cardH - footerH;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${cardW}" height="${cardH}" viewBox="0 0 ${cardW} ${cardH}">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#0B0F17" />
      <stop offset="100%" stop-color="#0F172A" />
    </linearGradient>
    <linearGradient id="accentBar" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#38BDF8" />
      <stop offset="100%" stop-color="#4ADE80" />
    </linearGradient>
  </defs>
  <rect width="${cardW}" height="${cardH}" rx="16" fill="url(#bgGrad)" />
  <rect x="0" y="0" width="${cardW}" height="4" fill="url(#accentBar)" />

  <!-- Header -->
  <text x="${outerPad}" y="42" fill="#F8FAFC" font-family="Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="24" font-weight="700" letter-spacing="-0.02em">${escapeXml(title)}</text>
  <text x="${outerPad}" y="68" fill="#94A3B8" font-family="Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="13">${escapeXml(subtitle)}</text>
  <g transform="translate(${outerPad}, 82)">
    <rect width="212" height="22" rx="11" fill="#0F2E1E" stroke="#22C55E" stroke-width="1" />
    <text x="106" y="15" text-anchor="middle" fill="#86EFAC" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" font-weight="700">DRIFT ${beforeDrift.maxDriftX.toFixed(1)} → ${afterDrift.maxDriftX.toFixed(1)}px (${reduction})</text>
  </g>
  <g transform="translate(${outerPad + 224}, 82)">
    <rect width="144" height="22" rx="11" fill="#0C2233" stroke="#38BDF8" stroke-width="1" />
    <text x="72" y="15" text-anchor="middle" fill="#7DD3FC" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" font-weight="700">MATTE HALO ${escapeXml(matteLabel)}</text>
  </g>

  <!-- BEFORE Row -->
  <rect x="${outerPad}" y="${headerH + 16}" width="${innerW}" height="${rowHeaderH}" rx="8" fill="#2A1215" stroke="#EF4444" stroke-width="1" />
  <text x="${outerPad + 14}" y="${headerH + 16 + 24}" fill="#FCA5A5" font-family="Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="13" font-weight="700">${escapeXml(beforeLabel)}</text>
  <text x="${outerPad + innerW - 14}" y="${headerH + 16 + 24}" text-anchor="end" fill="#F87171" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12" font-weight="700">BOOT DRIFT: ${beforeDrift.maxDriftX.toFixed(1)}px</text>
  ${beforeTiles}

  <!-- AFTER Row -->
  <rect x="${outerPad}" y="${afterRowY}" width="${innerW}" height="${rowHeaderH}" rx="8" fill="#0E291A" stroke="#22C55E" stroke-width="1" />
  <text x="${outerPad + 14}" y="${afterRowY + 24}" fill="#86EFAC" font-family="Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="13" font-weight="700">${escapeXml(afterLabel)}</text>
  <text x="${outerPad + innerW - 14}" y="${afterRowY + 24}" text-anchor="end" fill="#4ADE80" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12" font-weight="700">BOOT DRIFT: ${afterDrift.maxDriftX.toFixed(1)}px</text>
  ${afterTiles}

  <!-- Footer -->
  <line x1="${outerPad}" y1="${fy}" x2="${outerPad + innerW}" y2="${fy}" stroke="#1E293B" stroke-width="1" />
  <text x="${outerPad}" y="${fy + 32}" fill="#94A3B8" font-family="Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="12">Zero-dependency pure-Node pipeline · Delta-masked smear · Editable Godot 4 SpriteFrames .tres</text>
  <text x="${outerPad + innerW}" y="${fy + 32}" text-anchor="end" fill="#64748B" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11">MIT · pilot2d</text>
</svg>
`;
}

function renderCardSvgToPng(svgPath, pngPath, width = 1120, height = 734) {
  const chrome = findChromeBinary();
  if (!chrome?.found || !chrome.path) return false;
  const htmlPath = `${svgPath}.render.html`;
  const svgContent = fs.readFileSync(svgPath, 'utf8');
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#0B0F17;overflow:hidden;}</style></head><body>${svgContent}</body></html>`;
  fs.writeFileSync(htmlPath, html, 'utf8');
  try {
    const res = spawnFileCapture(chrome.path, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--hide-scrollbars',
      '--force-device-scale-factor=2',
      `--window-size=${width},${height}`,
      `--screenshot=${pngPath}`,
      `file://${htmlPath}`,
    ], { timeout: 30_000 });
    return res.status === 0 && fs.existsSync(pngPath);
  } finally {
    fs.rmSync(htmlPath, { force: true });
  }
}

function assertNoSymlinkDir(dirPath, label) {
  assertNoNullByte(dirPath, label);
  const resolved = path.resolve(dirPath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Pilot2DError(`${label} not found: ${redactPaths(dirPath)}`, 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect ${label}: ${redactPaths(err?.message ?? 'unknown')}`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError(`Path containment violation: refusing symlink for ${label}`, 2, 'SYMLINK_ESCAPE');
  }
  if (!stat.isDirectory()) {
    throw new Pilot2DError(`${label} is not a directory: ${redactPaths(dirPath)}`, 2, 'NOT_DIR');
  }
  return resolved;
}

function assertSafeContainedPng(rootDir, relName, label) {
  assertNoNullByte(relName, label);
  const candidate = path.join(rootDir, relName);
  let stat;
  try {
    stat = fs.lstatSync(candidate);
  } catch (err) {
    throw new Pilot2DError(`Cannot inspect ${label}: ${redactPaths(err?.message ?? 'unknown')}`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError(`Path containment violation: refusing symlink for ${label}`, 2, 'SYMLINK_ESCAPE');
  }
  if (!stat.isFile()) {
    throw new Pilot2DError(`Expected regular PNG file for ${label}`, 2, 'NOT_FILE');
  }
  return resolveContainedPath(rootDir, relName, { mustExist: true, rejectSymlinkLeaf: true });
}

function ingestExternalSprites({ srcDir, targetDir, cols = null }) {
  const resolvedSrc = assertNoSymlinkDir(srcDir, '--sprites-dir');
  const rootEntries = fs.readdirSync(resolvedSrc);
  const pngFiles = rootEntries
    .filter((f) => f.toLowerCase().endsWith('.png'))
    .sort(naturalCompareNames);

  if (pngFiles.length === 0) {
    throw new Pilot2DError(`--sprites-dir contains no PNG files: ${redactPaths(srcDir)}`, 2, 'INVALID_INPUT');
  }

  // Validate every root PNG entry strictly against symlinks & containment before any copy
  const safeRootPngMap = new Map();
  for (const f of pngFiles) {
    safeRootPngMap.set(f, assertSafeContainedPng(resolvedSrc, f, `--sprites-dir/${f}`));
  }

  // Validate optional clip subdirs upfront (rejecting symlinked dirs or symlinked PNGs)
  const clipSubSources = new Map();
  for (const clip of ['idle', 'run', 'parry']) {
    const sub = path.join(resolvedSrc, clip);
    let subStat = null;
    try {
      subStat = fs.lstatSync(sub);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        throw new Pilot2DError(`Cannot inspect --sprites-dir/${clip}: ${redactPaths(err?.message ?? 'unknown')}`, 2, 'IO_ERROR');
      }
    }
    if (!subStat) {
      clipSubSources.set(clip, null);
      continue;
    }
    if (subStat.isSymbolicLink()) {
      throw new Pilot2DError(`Path containment violation: refusing symlink for --sprites-dir/${clip}`, 2, 'SYMLINK_ESCAPE');
    }
    if (!subStat.isDirectory()) {
      throw new Pilot2DError(`Expected directory for --sprites-dir/${clip}`, 2, 'NOT_DIR');
    }
    const safeSub = resolveContainedPath(resolvedSrc, clip, { mustExist: true, rejectSymlinkLeaf: true });
    const subPngs = fs.readdirSync(safeSub)
      .filter((n) => n.toLowerCase().endsWith('.png'))
      .sort(naturalCompareNames)
      .map((n) => ({ name: n, absPath: assertSafeContainedPng(safeSub, n, `--sprites-dir/${clip}/${n}`) }));
    clipSubSources.set(clip, subPngs);
  }

  // P1-1: Wipe and recreate ALL 4 hero clip dirs cleanly so ZERO leftover demo frames mix in
  for (const clip of ['idle', 'run', 'slash', 'parry']) {
    const dst = path.join(targetDir, 'hero', clip);
    fs.rmSync(dst, { recursive: true, force: true });
    fs.mkdirSync(dst, { recursive: true });
  }

  const slashOut = path.join(targetDir, 'hero', 'slash');

  // Single horizontal strip mode when --cols N is given and 1 file or *-strip.png exists
  const stripFile = pngFiles.find((f) => /strip/i.test(f)) ?? (cols && pngFiles.length === 1 ? pngFiles[0] : null);
  let slashCount = 0;
  if (stripFile && cols && cols >= 2) {
    const sheet = decodePng(fs.readFileSync(safeRootPngMap.get(stripFile)));
    const cellW = Math.floor(sheet.width / cols);
    const cellH = sheet.height;
    const frames = sliceHorizontalSheet(sheet, cols, cellW, cellH);
    frames.forEach((fr, idx) => {
      fs.writeFileSync(path.join(slashOut, `slash_${idx}.png`), encodePng(fr));
    });
    slashCount = frames.length;
  } else {
    const chosen = pngFiles.filter((f) => /slash/i.test(f));
    const list = chosen.length >= 2 ? chosen : pngFiles;
    list.forEach((f, idx) => {
      fs.copyFileSync(safeRootPngMap.get(f), path.join(slashOut, `slash_${idx}.png`));
    });
    slashCount = list.length;
  }

  // Populate idle/run/parry cleanly (external subdir PNGs if present, else mirror slash_0.png)
  for (const clip of ['idle', 'run', 'parry']) {
    const dst = path.join(targetDir, 'hero', clip);
    const subEntries = clipSubSources.get(clip);
    if (subEntries && subEntries.length > 0) {
      for (const entry of subEntries) {
        fs.copyFileSync(entry.absPath, path.join(dst, entry.name));
      }
    } else {
      const firstSlash = path.join(slashOut, 'slash_0.png');
      const minNeeded = clip === 'parry' ? 2 : 4;
      for (let i = 0; i < minNeeded; i += 1) {
        fs.copyFileSync(firstSlash, path.join(dst, `${clip}_${i}.png`));
      }
    }
  }
  return { slashCount };
}

function parseCliArgs(argv) {
  let outDir = '';
  let secondCharacter = false;
  let useVm = false;
  let jsonMode = false;
  let externalSpritesDir = null;
  let cols = null;
  let renderCard = false;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--out' && argv[i + 1]) {
      outDir = argv[i + 1];
      i += 1;
    } else if (tok === '--sprites-dir' && argv[i + 1]) {
      externalSpritesDir = argv[i + 1];
      i += 1;
    } else if (tok === '--cols' && argv[i + 1]) {
      cols = Number.parseInt(argv[i + 1], 10);
      if (!Number.isInteger(cols) || cols < 1 || cols > 64) {
        throw new Error('--cols must be an integer in [1, 64]');
      }
      i += 1;
    } else if (tok === '--second-character') {
      secondCharacter = true;
    } else if (tok === '--vm') {
      useVm = true;
    } else if (tok === '--render-card') {
      renderCard = true;
    } else if (tok === '--json') {
      jsonMode = true;
    }
  }
  return { outDir, secondCharacter, useVm, jsonMode, externalSpritesDir, cols, renderCard };
}

export function runShowcase({
  outDir,
  secondCharacter = false,
  useVm = false,
  externalSpritesDir = null,
  cols = null,
  renderCard = false,
} = {}) {
  if (!outDir) throw new Error('Missing required --out <dir>');
  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(resolvedOut, { recursive: true });

  // Step 1 — Synthesize original MIT sprites (or ingest external --sprites-dir artist PNGs)
  const spritesDir = path.join(resolvedOut, 'sprites');
  const genSummary = generateDemoSprites({ outDir: spritesDir, secondCharacter });
  let externalSlashCount = null;
  if (externalSpritesDir) {
    externalSlashCount = ingestExternalSprites({ srcDir: externalSpritesDir, targetDir: spritesDir, cols }).slashCount;
  }
  const spriteGenMs = genSummary.spriteGenMs;

  // Step 2 — Run real pilot2d matte prep, aesthetic audit, Before/After anim build
  const buildStartMs = Date.now();
  const artBiblePath = path.join(resolvedOut, 'art-bible.json');
  writeShowcaseArtBible(artBiblePath);

  // 2a. Sage-green matte flood prep + anti-ugly aesthetic audit
  const prepDir = path.join(resolvedOut, 'prep');
  const prepRes = runPilot2d([
    'asset', 'prep', path.join(spritesDir, 'scarf-cutout-sage.png'),
    '--art-bible', artBiblePath,
    '--out', prepDir,
    '--matte', 'flood',
    '--key-color', '#8FA69A',
    '--feather', '18',
    '--godot-tres',
    '--json',
  ]);
  const prepAuditDir = path.join(resolvedOut, 'prep-audit');
  const prepAuditRes = runPilot2d([
    'aesthetic', 'audit',
    '--input', path.join(prepDir, 'scarf-cutout-sage.png'),
    '--out', prepAuditDir,
    '--json',
  ]);
  const prepAuditReport = parseJsonSafe(prepAuditRes.stdout);
  const matteHaloPct = prepAuditReport?.metrics?.[0]?.haloPct ?? prepAuditReport?.summary?.maxHaloPct ?? 0;

  // 2b. Copy Hero A rigs into spritesDir so relative `hero/*` paths resolve cleanly
  const beforeRigSrc = JSON.parse(fs.readFileSync(path.join(__dirname, 'hero-rig-before.json'), 'utf8'));
  const afterRigSrc = JSON.parse(fs.readFileSync(path.join(__dirname, 'hero-rig.json'), 'utf8'));
  if (externalSlashCount && externalSlashCount >= 2 && externalSlashCount !== 4) {
    const lastIdx = externalSlashCount - 1;
    const midIdx = Math.min(lastIdx - 1, Math.max(1, Math.floor(externalSlashCount / 2)));
    for (const r of [beforeRigSrc, afterRigSrc]) {
      r.clips.slash.phases = {
        windupFrames: [0],
        activeFrames: [midIdx],
        recoveryFrames: [lastIdx],
      };
      r.clips.slash.cancelWindows = [{ fromFrame: lastIdx, toFrame: lastIdx, allowActions: ['parry', 'run'] }];
      r.clips.slash.hitboxes = [{ frame: midIdx, rect: [128, 72, 118, 96], damage: 28, knockback: [180, -40], hitstopFrames: 4 }];
    }
    afterRigSrc.clips.slash.autoSmear.insertAfterFrame = Math.max(0, midIdx - 1);
  }
  fs.writeFileSync(path.join(spritesDir, 'hero-rig-before.json'), JSON.stringify(beforeRigSrc, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(spritesDir, 'hero-rig.json'), JSON.stringify(afterRigSrc, null, 2) + '\n', 'utf8');

  const heroBeforeDir = path.join(resolvedOut, 'hero-before');
  const heroAfterDir = path.join(resolvedOut, 'hero-after');
  const heroBeforeRes = runPilot2d([
    'anim', 'build',
    '--rig', path.join(spritesDir, 'hero-rig-before.json'),
    '--out', heroBeforeDir,
    '--max-jitter-px', '200',
    '--max-height-var', '0.85',
    '--json',
  ]);
  const heroAfterRes = runPilot2d([
    'anim', 'build',
    '--rig', path.join(spritesDir, 'hero-rig.json'),
    '--out', heroAfterDir,
    '--max-jitter-px', '80',
    '--max-height-var', '0.85',
    '--json',
  ]);

  const heroBeforeReport = parseJsonSafe(heroBeforeRes.stdout);
  const heroAfterReport = parseJsonSafe(heroAfterRes.stdout);
  if (!heroAfterReport?.ok) {
    throw new Error('Hero A after-build failed');
  }
  runPilot2d(['validate', 'anim-rig-report', path.join(heroAfterDir, 'hero-rig-report.json')]);
  const heroAuditRes = runPilot2d([
    'aesthetic', 'audit',
    '--input', path.join(heroAfterDir, 'hero-slash-sheet.png'),
    '--out', path.join(resolvedOut, 'hero-audit'),
    '--json',
  ]);
  const heroAudit = parseJsonSafe(heroAuditRes.stdout);

  const bClip = heroBeforeReport.clips.find((c) => c.clipName === 'slash');
  const aClip = heroAfterReport.clips.find((c) => c.clipName === 'slash');
  const bFrames = sliceHorizontalSheet(
    decodePng(fs.readFileSync(path.join(heroBeforeDir, bClip.sheetFile))),
    bClip.frameCount,
    bClip.cellSize[0],
    bClip.cellSize[1],
  );
  const aFrames = sliceHorizontalSheet(
    decodePng(fs.readFileSync(path.join(heroAfterDir, aClip.sheetFile))),
    aClip.frameCount,
    aClip.cellSize[0],
    aClip.cellSize[1],
  );
  const bDrift = measureSeriesMaxDriftX(bFrames);
  const aDrift = measureSeriesMaxDriftX(aFrames);
  const driftRatio = aDrift.maxDriftX > 0.05 ? Number((bDrift.maxDriftX / aDrift.maxDriftX).toFixed(1)) : 999;

  const flashFrames = aClip.hitFlashFile
    ? sliceHorizontalSheet(
        decodePng(fs.readFileSync(path.join(heroAfterDir, aClip.hitFlashFile))),
        aClip.frameCount,
        aClip.cellSize[0],
        aClip.cellSize[1],
      )
    : [];
  const compareImg = composeBeforeAfterCompare({
    title: 'PILOT2D COMBAT MOTION SHOWCASE  |  HERO A: LONG-BLADE RONIN',
    subtitle: 'REAL PILOT2D ANIM BUILD: TIGHT-BBOX VS PRESERVE-CELL + AUTO-SMEAR + HIT-FLASH + EDITABLE GODOT 4 .TRES',
    beforeFrames: bFrames,
    beforeDrift: bDrift,
    afterFrames: aFrames,
    afterDrift: aDrift,
    smearIndices: aClip.smearFrames ?? [],
    inbetweenIndices: aClip.inbetweenFrames ?? [],
    hitFlashFrame: flashFrames[Math.min(4, flashFrames.length - 1)] ?? null,
    matteHaloPct,
  });
  fs.writeFileSync(path.join(resolvedOut, 'before-after-slash-compare.png'), encodePng(compareImg));

  // V4/V5: Emit looping side-by-side APNG + publication-grade vector SVG card
  const animatedApngBuf = composeBeforeAfterApng({
    beforeFrames: bFrames,
    afterFrames: aFrames,
    frameDelayMs: 130,
    title: 'PILOT2D COMBAT MOTION SHOWCASE',
    subtitle: 'BEFORE: TIGHT-BBOX JITTER  VS  AFTER: PRESERVE-CELL + DELTA SMEAR',
    beforeLabel: `BEFORE: TIGHT-BBOX (${bDrift.maxDriftX.toFixed(1)}PX DRIFT)`,
    afterLabel: `AFTER: PRESERVE-CELL (${aDrift.maxDriftX.toFixed(1)}PX DRIFT)`,
  });
  fs.writeFileSync(path.join(resolvedOut, 'before-after-animated.png'), animatedApngBuf);

  const cardSvg = buildBeforeAfterCardSvg({
    title: 'pilot2d — Combat Motion Rescue',
    subtitle: 'Real pilot2d CLI output: tight-bbox teleport jitter vs preserve-cell foot-lock + delta-masked smear + Godot 4 .tres',
    beforeFrames: bFrames,
    beforeDrift: bDrift,
    afterFrames: aFrames,
    afterDrift: aDrift,
    smearIndices: aClip.smearFrames ?? [],
    inbetweenIndices: aClip.inbetweenFrames ?? [],
    hitFlashFrame: flashFrames[Math.min(4, flashFrames.length - 1)] ?? null,
    matteHaloPct,
  });
  const cardSvgPath = path.join(resolvedOut, 'before-after-card.svg');
  fs.writeFileSync(cardSvgPath, cardSvg, 'utf8');
  let cardPngRendered = false;
  if (renderCard) {
    cardPngRendered = renderCardSvgToPng(cardSvgPath, path.join(resolvedOut, 'before-after-card.png'), 1120, 734);
  }

  // Optional 2nd character (Hero B — Polearm Lancer)
  let lancerMetrics = null;
  if (secondCharacter) {
    const lRigBefore = path.join(spritesDir, 'lancer-rig-before.json');
    const lRigAfter = path.join(spritesDir, 'lancer-rig.json');
    writeLancerRig(lRigBefore, 'tight-bbox', false);
    writeLancerRig(lRigAfter, 'preserve-cell', true);
    const lBeforeDir = path.join(resolvedOut, 'lancer-before');
    const lAfterDir = path.join(resolvedOut, 'lancer-after');
    const lBeforeRes = runPilot2d([
      'anim', 'build', '--rig', lRigBefore, '--out', lBeforeDir,
      '--max-jitter-px', '200', '--max-height-var', '0.85', '--json',
    ]);
    const lAfterRes = runPilot2d([
      'anim', 'build', '--rig', lRigAfter, '--out', lAfterDir,
      '--max-jitter-px', '80', '--max-height-var', '0.85', '--json',
    ]);
    const lBeforeRep = parseJsonSafe(lBeforeRes.stdout);
    const lAfterRep = parseJsonSafe(lAfterRes.stdout);
    runPilot2d(['validate', 'anim-rig-report', path.join(lAfterDir, 'lancer-rig-report.json')]);
    const lbClip = lBeforeRep.clips.find((c) => c.clipName === 'thrust');
    const laClip = lAfterRep.clips.find((c) => c.clipName === 'thrust');
    const lbFrames = sliceHorizontalSheet(
      decodePng(fs.readFileSync(path.join(lBeforeDir, lbClip.sheetFile))),
      lbClip.frameCount,
      lbClip.cellSize[0],
      lbClip.cellSize[1],
    );
    const laFrames = sliceHorizontalSheet(
      decodePng(fs.readFileSync(path.join(lAfterDir, laClip.sheetFile))),
      laClip.frameCount,
      laClip.cellSize[0],
      laClip.cellSize[1],
    );
    const lbDrift = measureSeriesMaxDriftX(lbFrames);
    const laDrift = measureSeriesMaxDriftX(laFrames);
    const lFlash = laClip.hitFlashFile
      ? sliceHorizontalSheet(
          decodePng(fs.readFileSync(path.join(lAfterDir, laClip.hitFlashFile))),
          laClip.frameCount,
          laClip.cellSize[0],
          laClip.cellSize[1],
        )
      : [];
    const lCompare = composeBeforeAfterCompare({
      title: 'PILOT2D 2ND-CHARACTER REUSE  |  HERO B: POLEARM LANCER',
      subtitle: 'SAME PIPELINE, NEW WEAPON SILHOUETTE (+115PX SPEAR LUNGE) -> EDITABLE LANCER.TRES',
      beforeFrames: lbFrames,
      beforeDrift: lbDrift,
      afterFrames: laFrames,
      afterDrift: laDrift,
      smearIndices: laClip.smearFrames ?? [],
      inbetweenIndices: laClip.inbetweenFrames ?? [],
      hitFlashFrame: lFlash[Math.min(4, lFlash.length - 1)] ?? null,
      beforeLabel: 'BEFORE: TIGHT-BBOX (NO SMEAR)',
      afterLabel: 'AFTER: PRESERVE-CELL + AUTO-SMEAR + .TRES',
    });
    fs.writeFileSync(path.join(resolvedOut, 'lancer-before-after-compare.png'), encodePng(lCompare));
    lancerMetrics = {
      clip: 'thrust',
      beforeMaxDriftX: lbDrift.maxDriftX,
      afterMaxDriftX: laDrift.maxDriftX,
      driftReductionRatio: laDrift.maxDriftX > 0.05 ? Number((lbDrift.maxDriftX / laDrift.maxDriftX).toFixed(1)) : 999,
      beforeMaxCentroidJitterPx: lbClip.metrics.maxCentroidJitterPx,
      afterMaxCentroidJitterPx: laClip.metrics.maxCentroidJitterPx,
      beforeFrameCount: lbClip.frameCount,
      afterFrameCount: laClip.frameCount,
      indicesRemapped: Boolean(laClip.indicesRemapped),
      tresFile: 'lancer-after/lancer.tres',
      frameDataFile: 'lancer-after/lancer-frame-data.json',
      comparePng: 'lancer-before-after-compare.png',
    };
  }
  const pilot2dBuildMs = Date.now() - buildStartMs;

  // Step 3 — Scaffold real Godot 4.8 project & run pure-headless preflight (ZERO local GUI Godot!)
  const preflightStartMs = Date.now();
  const godotProjDir = path.join(resolvedOut, 'godot-project');
  runPilot2d(['init', godotProjDir, '--template', 'godot4-2d', '--resolution', '1280x720', '--force', '--json']);
  buildGodotShowcaseProject({ projDir: godotProjDir, heroAfterDir });
  const preflightRes = runPilot2d([
    'verify',
    '--project', godotProjDir,
    '--script', path.join(godotProjDir, 'pilot2d', 'replay.json'),
    '--gate', path.join(godotProjDir, 'pilot2d', 'gate.json'),
    '--preflight-only',
    '--json',
  ], { allowFail: true });
  const preflightReport = parseJsonSafe(preflightRes.stdout);
  let godotPreflight;
  if (preflightRes.status !== 0) {
    if (preflightReport?.error?.code === 'GODOT_NOT_FOUND') {
      godotPreflight = {
        ok: true,
        skipped: true,
        reason: 'godot_not_installed',
        checkedScripts: 0,
        localGuiGodotSpawned: false,
      };
    } else {
      const detail = redactPaths((preflightRes.stderr || preflightRes.stdout || '').trim()).slice(0, 800);
      throw new Error(`pilot2d verify --preflight-only exited ${preflightRes.status}: ${detail}`);
    }
  } else {
    godotPreflight = {
      ok: Boolean(preflightReport?.ok ?? true),
      checkedScripts: preflightReport?.preflight?.checkedScripts ?? preflightReport?.checkedScripts ?? null,
      localGuiGodotSpawned: false,
    };
  }
  const godotPreflightMs = Date.now() - preflightStartMs;

  // Step 4 — Optional live Lima Linux VM Godot 4.8 16-frame action-filmstrip capture
  let vmMetrics = null;
  let vmVerifyMs = 0;
  if (useVm) {
    const vmStartMs = Date.now();
    const vmOutDir = path.join(resolvedOut, 'vm-verify');
    const vmRes = runPilot2d([
      'verify',
      '--project', godotProjDir,
      '--script', path.join(godotProjDir, 'pilot2d', 'replay.json'),
      '--gate', path.join(godotProjDir, 'pilot2d', 'gate.json'),
      '--out', vmOutDir,
      '--driver', 'godot4',
      '--backend', 'linux-vm',
      '--json',
    ]);
    vmVerifyMs = Date.now() - vmStartMs;
    const vmReport = parseJsonSafe(vmRes.stdout);
    const filmstripPath = path.join(vmOutDir, 'action-filmstrip.png');
    const fsReportPath = path.join(vmOutDir, 'slash_combo-filmstrip.json');
    const fsReport = fs.existsSync(fsReportPath) ? parseJsonSafe(fs.readFileSync(fsReportPath, 'utf8')) : null;
    if (!fs.existsSync(filmstripPath)) {
      throw new Error('VM verify completed without generating action-filmstrip.png');
    }
    vmMetrics = {
      ok: true,
      backend: 'linux-vm',
      localGuiGodotSpawned: false,
      filmstripFile: 'vm-verify/action-filmstrip.png',
      filmstripFrameCount: fsReport?.frameCount ?? 0,
      reportHtml: 'vm-verify/report.html',
      gateResultFile: 'vm-verify/gate-result.json',
      gatePassed: Boolean(vmReport?.gateResult?.ok ?? vmReport?.ok ?? false),
      softwareRenderer: Boolean(vmReport?.telemetry?.remote?.softwareRenderer ?? true),
      runtimeErrors: vmReport?.telemetry?.runtimeErrors ?? 0,
    };
  }

  const metrics = {
    showcase: 'pilot2d-combat-motion-showcase',
    license: 'MIT',
    timings: {
      spriteGenMs,
      pilot2dBuildMs,
      godotPreflightMs,
      ...(useVm ? { vmVerifyMs } : {}),
    },
    mattePrep: {
      keyColor: '#8FA69A',
      matteMode: 'flood',
      feather: 18,
      auditOk: Boolean(prepAuditReport?.ok),
      haloPct: matteHaloPct,
    },
    heroA: {
      character: 'long-blade-ronin',
      clip: 'slash',
      beforeMaxDriftX: bDrift.maxDriftX,
      afterMaxDriftX: aDrift.maxDriftX,
      driftReductionRatio: driftRatio,
      beforeMaxCentroidJitterPx: bClip.metrics.maxCentroidJitterPx,
      afterMaxCentroidJitterPx: aClip.metrics.maxCentroidJitterPx,
      beforeFrameCount: bClip.frameCount,
      afterFrameCount: aClip.frameCount,
      indicesRemapped: Boolean(aClip.indicesRemapped),
      aestheticAuditOk: Boolean(heroAudit?.ok),
      tresFile: 'hero-after/hero.tres',
      frameDataFile: 'hero-after/hero-frame-data.json',
      comparePng: 'before-after-slash-compare.png',
      animatedApngFile: 'before-after-animated.png',
      cardSvgFile: 'before-after-card.svg',
      ...(cardPngRendered ? { cardPngFile: 'before-after-card.png' } : {}),
    },
    ...(lancerMetrics ? { heroB: lancerMetrics } : {}),
    godotPreflight,
    ...(vmMetrics ? { vmVerify: vmMetrics } : {}),
    prepOk: prepRes.status === 0,
  };

  // Sanity guard: fail immediately if any host path leaked into metrics
  const serialized = JSON.stringify(metrics, null, 2) + '\n';
  if (/\/(?:Users|home)\//i.test(serialized)) {
    throw new Error('Privacy guard triggered: host absolute path detected in showcase-metrics.json');
  }
  fs.writeFileSync(path.join(resolvedOut, 'showcase-metrics.json'), serialized, 'utf8');
  return metrics;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { outDir, secondCharacter, useVm, jsonMode, externalSpritesDir, cols, renderCard } = parseCliArgs(process.argv.slice(2));
    if (!outDir) {
      console.error('Usage: node examples/combat-motion-showcase/run-showcase.mjs --out <dir> [--sprites-dir <dir> [--cols <n>]] [--second-character] [--render-card] [--vm] [--json]');
      process.exit(2);
    }
    const metrics = runShowcase({ outDir, secondCharacter, useVm, externalSpritesDir, cols, renderCard });
    if (jsonMode) {
      console.log(JSON.stringify(metrics, null, 2));
    } else {
      console.log(`Showcase completed: ${outDir}`);
      console.log(`  Hero A slash boot drift: ${metrics.heroA.beforeMaxDriftX}px -> ${metrics.heroA.afterMaxDriftX}px (${metrics.heroA.driftReductionRatio}x)`);
      if (metrics.heroB) {
        console.log(`  Hero B thrust boot drift: ${metrics.heroB.beforeMaxDriftX}px -> ${metrics.heroB.afterMaxDriftX}px (${metrics.heroB.driftReductionRatio}x)`);
      }
      console.log(`  Matte flood haloPct: ${metrics.mattePrep.haloPct}%`);
      console.log(`  Timings: spriteGen=${metrics.timings.spriteGenMs}ms, pilot2dBuild=${metrics.timings.pilot2dBuildMs}ms, godotPreflight=${metrics.timings.godotPreflightMs}ms${useVm ? `, vmVerify=${metrics.timings.vmVerifyMs}ms` : ''}`);
    }
  } catch (err) {
    const exitCode = err instanceof Pilot2DError ? err.exitCode : 1;
    console.error(redactPaths(err?.message ?? String(err)));
    process.exit(exitCode);
  }
}
