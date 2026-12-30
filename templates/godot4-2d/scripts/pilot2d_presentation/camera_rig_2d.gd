class_name Pilot2DCameraRig2D
extends Camera2D

## Production 2D camera rig: squared trauma shake, directional impact kick,
## velocity look-ahead, smooth focus zoom, and level bounds clamping.

@export var trauma_decay: float = 2.0
@export var max_shake_offset: Vector2 = Vector2(20.0, 14.0)
@export var max_shake_rot_rad: float = 0.028
@export var kick_decay: float = 16.0
@export var look_ahead_strength: float = 0.14
@export var look_ahead_max_px: float = 88.0
@export var look_ahead_smooth: float = 6.0

var _trauma: float = 0.0
var _kick_offset: Vector2 = Vector2.ZERO
var _look_ahead_offset: Vector2 = Vector2.ZERO
var _target_velocity: Vector2 = Vector2.ZERO
var _base_offset: Vector2 = Vector2.ZERO
var _base_zoom: Vector2 = Vector2.ONE
var _world_bounds: Rect2 = Rect2()
var _has_bounds: bool = false
var _rng := RandomNumberGenerator.new()
var _focus_tween: Tween = null


func _ready() -> void:
	_base_offset = offset
	_base_zoom = zoom
	_rng.seed = 4208


func set_rng_seed(seed_value: int) -> void:
	_rng.seed = seed_value


func add_trauma(amount: float) -> void:
	if not is_finite(amount):
		return
	_trauma = clampf(_trauma + maxf(amount, 0.0), 0.0, 1.0)


func kick(direction: Vector2, px: float = 14.0) -> void:
	if not is_finite(px):
		return
	var dir := direction.normalized() if direction.length_squared() > 0.0001 else Vector2.RIGHT
	_kick_offset += dir * clampf(px, 0.0, 120.0)


func set_target_velocity(vel: Vector2) -> void:
	if is_finite(vel.x) and is_finite(vel.y):
		_target_velocity = vel


func set_world_bounds(bounds: Rect2) -> void:
	_world_bounds = bounds
	_has_bounds = bounds.size.x > 0.0 and bounds.size.y > 0.0
	limit_left = int(bounds.position.x) if _has_bounds else -10000000
	limit_top = int(bounds.position.y) if _has_bounds else -10000000
	limit_right = int(bounds.end.x) if _has_bounds else 10000000
	limit_bottom = int(bounds.end.y) if _has_bounds else 10000000


func focus_on(world_pos: Vector2, target_zoom: Vector2 = Vector2(1.18, 1.18), duration_sec: float = 0.45) -> void:
	if _focus_tween != null and _focus_tween.is_valid():
		_focus_tween.kill()
		_focus_tween = null
	var clamped_pos := _clamp_pos_to_bounds(world_pos)
	var clamped_zoom := Vector2(clampf(target_zoom.x, 0.25, 4.0), clampf(target_zoom.y, 0.25, 4.0))
	if duration_sec <= 0.001 or not is_inside_tree():
		global_position = clamped_pos
		zoom = clamped_zoom
		_base_zoom = clamped_zoom
		return
	_focus_tween = create_tween()
	_focus_tween.set_parallel(true)
	_focus_tween.set_trans(Tween.TRANS_CUBIC)
	_focus_tween.set_ease(Tween.EASE_OUT)
	_focus_tween.tween_property(self, "global_position", clamped_pos, duration_sec)
	_focus_tween.tween_property(self, "zoom", clamped_zoom, duration_sec)
	_base_zoom = clamped_zoom


func _clamp_pos_to_bounds(pos: Vector2) -> Vector2:
	if not _has_bounds:
		return pos
	return Vector2(
		clampf(pos.x, _world_bounds.position.x, _world_bounds.end.x),
		clampf(pos.y, _world_bounds.position.y, _world_bounds.end.y)
	)


func reset_rig() -> void:
	_trauma = 0.0
	_kick_offset = Vector2.ZERO
	_look_ahead_offset = Vector2.ZERO
	_target_velocity = Vector2.ZERO
	offset = _base_offset
	rotation = 0.0
	zoom = _base_zoom


func get_trauma() -> float:
	return _trauma


func step(dt: float) -> void:
	if not is_finite(dt) or dt <= 0.0:
		return
	var safe_dt := clampf(dt, 0.0, 0.1)

	# Decay squared trauma shake
	if _trauma > 0.0:
		_trauma = maxf(0.0, _trauma - trauma_decay * safe_dt)
	var shake := _trauma * _trauma
	var shake_off := Vector2(
		_rng.randf_range(-1.0, 1.0) * max_shake_offset.x * shake,
		_rng.randf_range(-1.0, 1.0) * max_shake_offset.y * shake
	)
	rotation = _rng.randf_range(-1.0, 1.0) * max_shake_rot_rad * shake

	# Exponential decay directional impact kick
	_kick_offset = _kick_offset.lerp(Vector2.ZERO, 1.0 - exp(-kick_decay * safe_dt))
	if _kick_offset.length_squared() < 0.01:
		_kick_offset = Vector2.ZERO

	# Smooth velocity look-ahead
	var desired_ahead := _target_velocity * look_ahead_strength
	if desired_ahead.length() > look_ahead_max_px:
		desired_ahead = desired_ahead.normalized() * look_ahead_max_px
	_look_ahead_offset = _look_ahead_offset.lerp(desired_ahead, 1.0 - exp(-look_ahead_smooth * safe_dt))

	offset = _base_offset + _look_ahead_offset + _kick_offset + shake_off


func _physics_process(delta: float) -> void:
	step(delta)
