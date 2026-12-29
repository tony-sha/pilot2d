class_name Pilot2DMotionJuice2D
extends Node

## Zero-invasion 2D action juice controller providing:
## - Critically-damped foot-anchored Squash & Stretch
## - Velocity-driven run lean & stationary idle breathing
## - Pre-allocated pooled Afterimage trail (fixed pool_size = 12, zero leaks)
## - Pure-white hit-flash pulse restoring base modulate cleanly

@export var pool_size: int = 12
@export var squash_stiffness: float = 280.0
@export var squash_damping: float = 28.0
@export var max_lean_rad: float = 0.14
@export var run_speed_ref: float = 260.0
@export var breathe_amplitude: float = 0.03
@export var breathe_freq_hz: float = 0.75
@export var foot_anchor_height_px: float = 0.0
@export var auto_process: bool = true

var _target: Node2D = null
var _base_scale: Vector2 = Vector2.ONE
var _base_rotation: float = 0.0
var _base_position: Vector2 = Vector2.ZERO
var _base_modulate: Color = Color.WHITE
var _base_self_modulate: Color = Color.WHITE

var _squash_scale: Vector2 = Vector2.ONE
var _squash_vel: Vector2 = Vector2.ZERO
var _lean_rad: float = 0.0
var _breathe_phase: float = 0.0

var _hit_flash_remaining: float = 0.0
var _hit_flash_duration: float = 0.08

var _afterimage_pool: Array[Dictionary] = []
var _afterimage_cursor: int = 0
var _pool_root: Node2D = null

## Attach non-invasively to any Node2D character visual (Sprite2D, AnimatedSprite2D, etc.).
func bind(target: Node2D) -> void:
	if _target != null and is_instance_valid(_target):
		_target.scale = _base_scale
		_target.rotation = _base_rotation
		_target.position = _base_position
		_target.modulate = _base_modulate
		_target.self_modulate = _base_self_modulate
	_cleanup_afterimage_pool()
	_target = target
	_hit_flash_remaining = 0.0
	if _target == null:
		return
	_base_scale = _target.scale
	_base_rotation = _target.rotation
	_base_position = _target.position
	_base_modulate = _target.modulate
	_base_self_modulate = _target.self_modulate
	_squash_scale = Vector2.ONE
	_squash_vel = Vector2.ZERO
	_init_afterimage_pool()

func _cleanup_afterimage_pool() -> void:
	for slot in _afterimage_pool:
		var node = slot.get("node", null)
		if node != null and is_instance_valid(node):
			node.visible = false
			if not node.is_queued_for_deletion():
				node.queue_free()
	_afterimage_pool.clear()
	_afterimage_cursor = 0
	if _pool_root != null and is_instance_valid(_pool_root):
		_pool_root.visible = false
		if not _pool_root.is_queued_for_deletion():
			_pool_root.queue_free()
	_pool_root = null

func _init_afterimage_pool() -> void:
	_cleanup_afterimage_pool()
	var cap := clampi(pool_size, 1, 32)
	if _target == null or not is_inside_tree():
		for _i in range(cap):
			_afterimage_pool.append({
				"node": null,
				"active": false,
				"remaining": 0.0,
				"lifetime": 0.18,
				"tint": Color(1.0, 0.9, 0.6, 0.5),
			})
		return
	if _pool_root == null and _target.get_parent() != null:
		_pool_root = Node2D.new()
		_pool_root.name = "Pilot2DAfterimagePool"
		_pool_root.z_index = _target.z_index - 1
		_target.get_parent().add_child(_pool_root)
	for _i in range(cap):
		var ghost_node: Node2D = null
		if _pool_root != null:
			var spr := Sprite2D.new()
			spr.visible = false
			_pool_root.add_child(spr)
			ghost_node = spr
		_afterimage_pool.append({
			"node": ghost_node,
			"active": false,
			"remaining": 0.0,
			"lifetime": 0.18,
			"tint": Color(1.0, 0.9, 0.6, 0.5),
		})

func _ensure_pool_initialized() -> void:
	if _afterimage_pool.is_empty():
		_init_afterimage_pool()

func _process(delta: float) -> void:
	if auto_process:
		step(delta)

## Trigger an elastic squash/stretch impulse (e.g. Vector2(1.25, 0.78)).
func trigger_squash(target_scale: Vector2) -> void:
	_squash_scale = Vector2(
		clampf(target_scale.x, 0.4, 2.0),
		clampf(target_scale.y, 0.4, 2.0),
	)
	_squash_vel = Vector2.ZERO
	_apply_transform()

func on_jump() -> void:
	trigger_squash(Vector2(0.78, 1.28))

func on_land(impact_ratio: float = 1.0) -> void:
	var k := clampf(impact_ratio, 0.2, 1.5)
	trigger_squash(Vector2(1.0 + 0.26 * k, 1.0 - 0.24 * k))

func on_attack_phase(phase: String) -> void:
	match phase.to_upper():
		"WINDUP":
			trigger_squash(Vector2(0.88, 1.12))
		"ACTIVE":
			trigger_squash(Vector2(1.24, 0.84))
		"RECOVERY":
			trigger_squash(Vector2(0.95, 1.05))

## Update velocity-driven run lean and stationary idle breathing.
func update_locomotion(velocity: Vector2, grounded: bool, delta: float) -> void:
	var dt := clampf(delta, 0.0, 0.05)
	var speed_ratio := clampf(velocity.x / maxf(1.0, run_speed_ref), -1.0, 1.0)
	var target_lean := speed_ratio * max_lean_rad if grounded else speed_ratio * max_lean_rad * 0.5
	_lean_rad = lerpf(_lean_rad, target_lean, minf(1.0, dt * 14.0))
	if grounded and absf(velocity.x) < 8.0:
		_breathe_phase += dt * TAU * breathe_freq_hz
	else:
		_breathe_phase = lerpf(_breathe_phase, 0.0, minf(1.0, dt * 6.0))
	_apply_transform()

## Trigger a crisp pure-white hit-flash pulse restoring the target's exact prior modulate/self_modulate automatically.
func trigger_hit_flash(duration_sec: float = 0.08) -> void:
	if _hit_flash_remaining <= 0.0 and _target != null and is_instance_valid(_target):
		_base_modulate = _target.modulate
		_base_self_modulate = _target.self_modulate
	_hit_flash_duration = maxf(0.01, duration_sec)
	_hit_flash_remaining = _hit_flash_duration
	if _target != null and is_instance_valid(_target):
		_target.self_modulate = Color(4.0, 4.0, 4.0, 1.0)

## Spawn a pooled afterimage ghost at the target's current transform (bounded by `pool_size`).
func spawn_afterimage(tint: Color = Color(0.95, 0.85, 0.55, 0.55), lifetime_sec: float = 0.18) -> bool:
	_ensure_pool_initialized()
	if _afterimage_pool.is_empty():
		return false
	var life := maxf(0.02, lifetime_sec)
	var slot_idx := _afterimage_cursor
	_afterimage_cursor = (_afterimage_cursor + 1) % _afterimage_pool.size()
	var slot: Dictionary = _afterimage_pool[slot_idx]
	slot["active"] = true
	slot["remaining"] = life
	slot["lifetime"] = life
	slot["tint"] = tint

	var node = slot.get("node", null)
	if node is Sprite2D and _target != null:
		var spr: Sprite2D = node
		spr.global_position = _target.global_position
		spr.global_rotation = _target.global_rotation
		spr.global_scale = _target.global_scale
		spr.modulate = tint
		if _target is Sprite2D:
			var src_s: Sprite2D = _target
			spr.texture = src_s.texture
			spr.region_enabled = src_s.region_enabled
			spr.region_rect = src_s.region_rect
			spr.offset = src_s.offset
			spr.flip_h = src_s.flip_h
			spr.flip_v = src_s.flip_v
		elif _target is AnimatedSprite2D:
			var anim_s: AnimatedSprite2D = _target
			if anim_s.sprite_frames != null and anim_s.sprite_frames.has_animation(anim_s.animation):
				spr.texture = anim_s.sprite_frames.get_frame_texture(anim_s.animation, anim_s.frame)
				spr.offset = anim_s.offset
				spr.flip_h = anim_s.flip_h
				spr.flip_v = anim_s.flip_v
		spr.visible = true
	return true

func get_pool_capacity() -> int:
	_ensure_pool_initialized()
	return _afterimage_pool.size()

func get_active_afterimage_count() -> int:
	var count := 0
	for slot in _afterimage_pool:
		if bool(slot.get("active", false)):
			count += 1
	return count

func get_current_squash_scale() -> Vector2:
	return _squash_scale

func is_hit_flashing() -> bool:
	return _hit_flash_remaining > 0.0

## Deterministic simulation step (safe to call directly in headless tests).
func step(delta: float) -> void:
	var dt := clampf(delta, 0.0, 0.05)

	# 1. Critically-damped spring return to Vector2.ONE
	var accel := (Vector2.ONE - _squash_scale) * squash_stiffness - _squash_vel * squash_damping
	_squash_vel += accel * dt
	_squash_scale += _squash_vel * dt

	# 2. Hit-flash decay
	if _hit_flash_remaining > 0.0:
		_hit_flash_remaining = maxf(0.0, _hit_flash_remaining - dt)
		if _hit_flash_remaining <= 0.0 and _target != null and is_instance_valid(_target):
			_target.self_modulate = _base_self_modulate
			_target.modulate = _base_modulate

	# 3. Afterimage pool decay
	for slot in _afterimage_pool:
		if not bool(slot.get("active", false)):
			continue
		var rem := float(slot.get("remaining", 0.0)) - dt
		slot["remaining"] = rem
		var node = slot.get("node", null)
		if rem <= 0.0:
			slot["active"] = false
			slot["remaining"] = 0.0
			if node is Sprite2D:
				node.visible = false
		elif node is Sprite2D:
			var life := maxf(0.01, float(slot.get("lifetime", 0.18)))
			var base_tint: Color = slot.get("tint", Color.WHITE)
			var ratio := clampf(rem / life, 0.0, 1.0)
			node.modulate = Color(base_tint.r, base_tint.g, base_tint.b, base_tint.a * ratio)

	_apply_transform()

func _apply_transform() -> void:
	if _target == null:
		return
	var breathe_y := sin(_breathe_phase) * breathe_amplitude
	var breathe_x := -breathe_y * 0.5
	var final_factor := Vector2(
		_squash_scale.x + breathe_x,
		_squash_scale.y + breathe_y,
	)
	_target.scale = Vector2(_base_scale.x * final_factor.x, _base_scale.y * final_factor.y)
	_target.rotation = _base_rotation + _lean_rad
	if foot_anchor_height_px > 0.0:
		var y_shift := (1.0 - final_factor.y) * foot_anchor_height_px * 0.5
		_target.position = Vector2(_base_position.x, _base_position.y + y_shift)

func _exit_tree() -> void:
	if _target != null and is_instance_valid(_target):
		_target.scale = _base_scale
		_target.rotation = _base_rotation
		_target.position = _base_position
		_target.modulate = _base_modulate
		_target.self_modulate = _base_self_modulate
	_cleanup_afterimage_pool()
