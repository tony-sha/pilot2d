class_name Pilot2DLocomotion2D
extends Node

## Reusable 2D living locomotion controller providing:
## - Velocity-driven idle/walk/run animation switching with proportional speed_scale
## - Facing flip with deadzone hysteresis
## - Exact frame-indexed footstep_frame_hit signal
## - 2.5D parabolic arc jump (CROUCH -> AIRBORNE -> LANDING) with height-decoupled shadow

signal footstep_frame_hit(anim_name: String, frame_idx: int, world_pos: Vector2)
signal jump_phase_changed(phase: String)
signal jump_landed(landing_pos: Vector2)

@export var idle_anim: String = "idle"
@export var walk_anim: String = "walk"
@export var run_anim: String = "run"
@export var walk_speed_threshold: float = 12.0
@export var run_speed_threshold: float = 175.0
@export var base_walk_speed: float = 120.0
@export var base_run_speed: float = 240.0
@export var min_speed_scale: float = 0.65
@export var max_speed_scale: float = 1.65
@export var flip_deadzone_x: float = 8.0
@export var shadow_min_scale: float = 0.45
@export var shadow_min_alpha: float = 0.25
@export var crouch_squash: Vector2 = Vector2(1.18, 0.80)
@export var takeoff_stretch: Vector2 = Vector2(0.84, 1.22)
@export var land_squash: Vector2 = Vector2(1.24, 0.78)
@export var landing_hold_time: float = 0.10

var _sprite: AnimatedSprite2D = null
var _shadow: Node2D = null
var _visual_root: Node2D = null

var _base_sprite_pos: Vector2 = Vector2.ZERO
var _base_visual_pos: Vector2 = Vector2.ZERO
var _base_visual_scale: Vector2 = Vector2.ONE
var _base_sprite_scale: Vector2 = Vector2.ONE
var _base_shadow_scale: Vector2 = Vector2.ONE
var _base_shadow_alpha: float = 1.0

var _footstep_frames: Dictionary = {}
var _last_anim: String = ""
var _last_frame: int = -1

var _jump_phase: String = "IDLE"
var _jump_from: Vector2 = Vector2.ZERO
var _jump_to: Vector2 = Vector2.ZERO
var _jump_arc_height: float = 96.0
var _jump_duration: float = 0.42
var _jump_crouch_time: float = 0.08
var _jump_elapsed: float = 0.0
var _jump_height: float = 0.0

## Attach sprite, optional ground shadow node, and optional elevated visual root.
func bind(sprite: AnimatedSprite2D, shadow_node: Node2D = null, visual_root: Node2D = null) -> void:
	_restore_base_transforms()
	_sprite = sprite
	_shadow = shadow_node
	_visual_root = visual_root
	_last_anim = ""
	_last_frame = -1
	_jump_phase = "IDLE"
	_jump_elapsed = 0.0
	_jump_height = 0.0

	if _sprite != null and is_instance_valid(_sprite):
		_base_sprite_pos = _sprite.position
		_base_sprite_scale = _sprite.scale
	if _visual_root != null and is_instance_valid(_visual_root):
		_base_visual_pos = _visual_root.position
		_base_visual_scale = _visual_root.scale
	if _shadow != null and is_instance_valid(_shadow):
		_base_shadow_scale = _shadow.scale
		_base_shadow_alpha = _shadow.modulate.a

## Register exact contact frame indices that emit footstep_frame_hit for an animation.
func set_footstep_frames(anim_name: String, frame_indices: Array[int]) -> void:
	var unique_frames: Array[int] = []
	for idx in frame_indices:
		if idx >= 0 and not unique_frames.has(idx):
			unique_frames.append(idx)
	unique_frames.sort()
	_footstep_frames[anim_name] = unique_frames

## Update animation choice, proportional stride speed_scale, facing flip, and exact footstep signal.
func update_locomotion(velocity: Vector2, delta: float) -> void:
	if _sprite == null or not is_instance_valid(_sprite):
		return
	var _dt := clampf(delta, 0.0, 0.05) if (is_finite(delta) and delta > 0.0) else 0.0
	var vx := velocity.x if is_finite(velocity.x) else 0.0
	var vy := velocity.y if is_finite(velocity.y) else 0.0
	var safe_vel := Vector2(vx, vy)
	var speed := safe_vel.length()

	if absf(vx) > flip_deadzone_x:
		_sprite.flip_h = vx < 0.0

	var target_anim := _resolve_target_anim(speed)
	if _sprite.sprite_frames != null and _sprite.sprite_frames.has_animation(target_anim):
		if String(_sprite.animation) != target_anim:
			_sprite.animation = StringName(target_anim)
			_last_anim = target_anim
			_last_frame = -1
			if _sprite.is_inside_tree() and not _sprite.is_playing():
				_sprite.play()

	var target_scale := 1.0
	if target_anim == run_anim and speed >= walk_speed_threshold:
		target_scale = clampf(speed / maxf(1.0, base_run_speed), min_speed_scale, max_speed_scale)
	elif target_anim == walk_anim and speed >= walk_speed_threshold:
		target_scale = clampf(speed / maxf(1.0, base_walk_speed), min_speed_scale, max_speed_scale)
	_sprite.speed_scale = target_scale

	_check_footstep_hit()

func _resolve_target_anim(speed: float) -> String:
	var sf := _sprite.sprite_frames if (_sprite != null and is_instance_valid(_sprite)) else null
	if speed >= run_speed_threshold:
		if sf == null or sf.has_animation(run_anim):
			return run_anim
		if sf.has_animation(walk_anim):
			return walk_anim
	elif speed >= walk_speed_threshold:
		if sf == null or sf.has_animation(walk_anim):
			return walk_anim
	if sf == null or sf.has_animation(idle_anim):
		return idle_anim
	return String(_sprite.animation) if _sprite != null else idle_anim

func _check_footstep_hit() -> void:
	if _sprite == null or not is_instance_valid(_sprite):
		return
	var anim_name := String(_sprite.animation)
	var frame_idx := _sprite.frame
	if anim_name == _last_anim and frame_idx == _last_frame:
		return
	_last_anim = anim_name
	_last_frame = frame_idx

	if _jump_phase == "AIRBORNE" or _jump_phase == "CROUCH":
		return
	if not _footstep_frames.has(anim_name):
		return
	var frames: Array = _footstep_frames[anim_name]
	if frames.has(frame_idx):
		var world_pos := _sprite.global_position if _sprite.is_inside_tree() else _sprite.position
		footstep_frame_hit.emit(anim_name, frame_idx, world_pos)

## Begin a 2.5D parabolic arc jump with crouch anticipation, airborne stretch, landing squash, and shadow decoupling.
func start_arc_jump(
	from_pos: Vector2,
	to_pos: Vector2,
	arc_height: float = 96.0,
	duration: float = 0.42,
	crouch_time: float = 0.08
) -> void:
	_jump_from = from_pos
	_jump_to = to_pos
	_jump_arc_height = maxf(0.0, arc_height)
	_jump_duration = maxf(0.05, duration)
	_jump_crouch_time = maxf(0.0, crouch_time)
	_jump_elapsed = 0.0
	_jump_height = 0.0
	if _jump_crouch_time > 0.0:
		_set_jump_phase("CROUCH")
		_apply_visual_pose(0.0, crouch_squash)
	else:
		_set_jump_phase("AIRBORNE")
		_apply_visual_pose(0.0, takeoff_stretch)
	_apply_shadow_pose(_jump_from, 0.0)

## Advance the active parabolic arc jump deterministically (safe for headless tests).
func step_jump(delta: float) -> Dictionary:
	var dt := clampf(delta, 0.0, 0.1) if is_finite(delta) else 0.0
	if _jump_phase == "IDLE":
		return {
			"active": false,
			"phase": _jump_phase,
			"height": 0.0,
			"progress": 1.0,
			"world_pos": _jump_to,
		}

	_jump_elapsed += dt
	var air_start := _jump_crouch_time
	var air_end := air_start + _jump_duration
	var total_end := air_end + maxf(0.0, landing_hold_time)

	if _jump_elapsed < air_start:
		var t_c := _jump_elapsed / maxf(0.001, air_start)
		var sq := Vector2.ONE.lerp(crouch_squash, sin(t_c * PI * 0.5))
		_jump_height = 0.0
		_apply_visual_pose(0.0, sq)
		_apply_shadow_pose(_jump_from, 0.0)
		return {
			"active": true,
			"phase": _jump_phase,
			"height": 0.0,
			"progress": 0.0,
			"world_pos": _jump_from,
		}

	if _jump_elapsed < air_end:
		if _jump_phase != "AIRBORNE":
			_set_jump_phase("AIRBORNE")
		var u := clampf((_jump_elapsed - air_start) / _jump_duration, 0.0, 1.0)
		var ground_pos := _jump_from.lerp(_jump_to, u)
		_jump_height = 4.0 * u * (1.0 - u) * _jump_arc_height
		var stretch_factor := absf(1.0 - 2.0 * u)
		var air_scale := Vector2.ONE.lerp(takeoff_stretch, stretch_factor)
		_apply_visual_pose(_jump_height, air_scale)
		_apply_shadow_pose(ground_pos, _jump_height)
		return {
			"active": true,
			"phase": _jump_phase,
			"height": _jump_height,
			"progress": u,
			"world_pos": ground_pos,
		}

	if _jump_phase != "LANDING":
		_jump_height = 0.0
		_set_jump_phase("LANDING")
		_apply_visual_pose(0.0, land_squash)
		_apply_shadow_pose(_jump_to, 0.0)
		jump_landed.emit(_jump_to)

	if _jump_elapsed >= total_end:
		_jump_height = 0.0
		_apply_visual_pose(0.0, Vector2.ONE)
		_apply_shadow_pose(_jump_to, 0.0)
		_set_jump_phase("IDLE")
		return {
			"active": false,
			"phase": "IDLE",
			"height": 0.0,
			"progress": 1.0,
			"world_pos": _jump_to,
		}

	var t_l := clampf((_jump_elapsed - air_end) / maxf(0.001, landing_hold_time), 0.0, 1.0)
	var rec_scale := land_squash.lerp(Vector2.ONE, t_l)
	_apply_visual_pose(0.0, rec_scale)
	_apply_shadow_pose(_jump_to, 0.0)
	return {
		"active": true,
		"phase": _jump_phase,
		"height": 0.0,
		"progress": 1.0,
		"world_pos": _jump_to,
	}

func get_jump_phase() -> String:
	return _jump_phase

func is_jumping() -> bool:
	return _jump_phase != "IDLE"

func get_current_jump_height() -> float:
	return _jump_height

func _set_jump_phase(next_phase: String) -> void:
	if _jump_phase == next_phase:
		return
	_jump_phase = next_phase
	jump_phase_changed.emit(next_phase)

func _apply_visual_pose(height: float, squash_scale: Vector2) -> void:
	if _visual_root != null and is_instance_valid(_visual_root):
		_visual_root.position = Vector2(_base_visual_pos.x, _base_visual_pos.y - height)
		_visual_root.scale = Vector2(
			_base_visual_scale.x * squash_scale.x,
			_base_visual_scale.y * squash_scale.y,
		)
	elif _sprite != null and is_instance_valid(_sprite):
		_sprite.position = Vector2(_base_sprite_pos.x, _base_sprite_pos.y - height)
		_sprite.scale = Vector2(
			_base_sprite_scale.x * squash_scale.x,
			_base_sprite_scale.y * squash_scale.y,
		)

func _apply_shadow_pose(ground_pos: Vector2, height: float) -> void:
	if _shadow == null or not is_instance_valid(_shadow):
		return
	var h_ratio := clampf(height / maxf(1.0, _jump_arc_height), 0.0, 1.0)
	if _shadow.is_inside_tree():
		_shadow.global_position = ground_pos
	else:
		_shadow.position = ground_pos
	var s := lerpf(1.0, shadow_min_scale, h_ratio)
	_shadow.scale = Vector2(_base_shadow_scale.x * s, _base_shadow_scale.y * s)
	var c := _shadow.modulate
	c.a = lerpf(_base_shadow_alpha, shadow_min_alpha, h_ratio)
	_shadow.modulate = c

func _restore_base_transforms() -> void:
	if _visual_root != null and is_instance_valid(_visual_root):
		_visual_root.position = _base_visual_pos
		_visual_root.scale = _base_visual_scale
	if _sprite != null and is_instance_valid(_sprite):
		_sprite.position = _base_sprite_pos
		_sprite.scale = _base_sprite_scale
	if _shadow != null and is_instance_valid(_shadow):
		_shadow.scale = _base_shadow_scale
		var c := _shadow.modulate
		c.a = _base_shadow_alpha
		_shadow.modulate = c

func _exit_tree() -> void:
	_restore_base_transforms()
