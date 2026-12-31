class_name Pilot2DJuiceDirector2D
extends Node

## Tactile game-feel director: real-time unscaled hitstop with guaranteed restore,
## eye-safe exposure flash, one-call impact_punch coordinator, and NaN/Inf-safe
## analytical second-order spring-damper helper.

## Analytical second-order spring-damper (f = frequency Hz, zeta = damping ratio, r = initial response).
## Safe under dt = 0, NaN, Inf, or huge frame spikes (clamped dt + closed-form stability).
class AnalyticalSpring extends RefCounted:
	var position: Vector2 = Vector2.ZERO
	var velocity: Vector2 = Vector2.ZERO
	var target: Vector2 = Vector2.ZERO
	var _prev_target: Vector2 = Vector2.ZERO
	var frequency: float = 3.2
	var damping_ratio: float = 0.72
	var response: float = 0.25

	func _init(
		initial: Vector2 = Vector2.ZERO,
		f: float = 3.2,
		zeta: float = 0.72,
		r: float = 0.25
	) -> void:
		position = initial
		target = initial
		_prev_target = initial
		velocity = Vector2.ZERO
		frequency = maxf(0.1, f if is_finite(f) else 3.2)
		damping_ratio = maxf(0.05, zeta if is_finite(zeta) else 0.72)
		response = r if is_finite(r) else 0.0

	func snap(pos: Vector2) -> void:
		if is_finite(pos.x) and is_finite(pos.y):
			position = pos
			target = pos
			_prev_target = pos
			velocity = Vector2.ZERO

	func impulse(dv: Vector2) -> void:
		if is_finite(dv.x) and is_finite(dv.y):
			velocity += dv

	func step(dt: float, next_target: Variant = null) -> Vector2:
		if next_target is Vector2:
			var t_vec: Vector2 = next_target
			if is_finite(t_vec.x) and is_finite(t_vec.y):
				target = t_vec
		if not is_finite(dt) or dt <= 0.0:
			return position
		if not is_finite(position.x) or not is_finite(position.y):
			position = target
			velocity = Vector2.ZERO
		if not is_finite(velocity.x) or not is_finite(velocity.y):
			velocity = Vector2.ZERO

		var clamped_dt := clampf(dt, 0.0, 0.1)
		var substeps := maxi(1, int(ceil(clamped_dt / 0.02)))
		var h := clamped_dt / float(substeps)

		var w := TAU * frequency
		var k1 := damping_ratio / (PI * frequency)
		var k2 := 1.0 / maxf(w * w, 0.0001)
		var k3 := response * damping_ratio / maxf(w, 0.0001)

		# Pole-matched clamped k2 for unconditional stability on large h
		var k2_stable := maxf(k2, maxf(h * h * 0.5 + h * k1 * 0.5, h * k1))
		for _i in range(substeps):
			var target_vel := (target - _prev_target) / maxf(h, 0.0001)
			_prev_target = target
			var accel := (target + k3 * target_vel - position - k1 * velocity) / k2_stable
			var next_vel := velocity + h * accel
			var next_pos := position + h * next_vel
			if is_finite(next_pos.x) and is_finite(next_pos.y) and is_finite(next_vel.x) and is_finite(next_vel.y):
				velocity = next_vel
				position = next_pos
			else:
				position = target
				velocity = Vector2.ZERO
				break
		return position


const VFX_SCRIPT_FALLBACK_PATH := "res://scripts/pilot2d_presentation/vfx_burst_2d.gd"

static var _global_hitstop_owners: Dictionary = {}
static var _global_base_time_scale: float = 1.0

@export var atmosphere_path: NodePath
@export var camera_rig_path: NodePath

var _hitstop_active: bool = false
var _hitstop_end_usec: int = 0
var _vfx_script: Script = null

var _flash_amount: float = 0.0
var _flash_decay_rate: float = 3.0
var _flash_tint: Color = Color(1.0, 0.96, 0.88, 1.0)
var _fallback_flash_layer: CanvasLayer = null
var _fallback_flash_rect: ColorRect = null


func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS


static func create_spring(
	initial: Vector2 = Vector2.ZERO,
	f: float = 3.2,
	zeta: float = 0.72,
	r: float = 0.25
) -> AnalyticalSpring:
	return AnalyticalSpring.new(initial, f, zeta, r)


func _get_atmosphere() -> Node:
	if atmosphere_path.is_empty():
		return null
	return get_node_or_null(atmosphere_path)


func _get_camera_rig() -> Node:
	if camera_rig_path.is_empty():
		return null
	return get_node_or_null(camera_rig_path)


func _get_vfx_script() -> Script:
	if _vfx_script != null:
		return _vfx_script
	var script_obj: Script = get_script() as Script
	if script_obj != null:
		var base_dir := script_obj.resource_path.get_base_dir()
		if not base_dir.is_empty():
			var sibling := base_dir.path_join("vfx_burst_2d.gd").simplify_path()
			if ResourceLoader.exists(sibling):
				_vfx_script = load(sibling) as Script
				if _vfx_script != null:
					return _vfx_script
	if ResourceLoader.exists(VFX_SCRIPT_FALLBACK_PATH):
		_vfx_script = load(VFX_SCRIPT_FALLBACK_PATH) as Script
	return _vfx_script


static func _recompute_hitstop_time_scale() -> void:
	if _global_hitstop_owners.is_empty():
		var restore := _global_base_time_scale
		Engine.time_scale = restore if is_finite(restore) and restore > 0.0 else 1.0
		return
	var min_scale := 1.0
	for s in _global_hitstop_owners.values():
		var sf := float(s)
		if is_finite(sf):
			min_scale = minf(min_scale, clampf(sf, 0.0, 1.0))
	Engine.time_scale = min_scale


func trigger_hitstop(duration_sec: float = 0.065, time_scale: float = 0.05) -> void:
	if not is_finite(duration_sec) or duration_sec <= 0.0:
		return
	var clamped_dur := clampf(duration_sec, 0.005, 0.5)
	var clamped_scale := clampf(time_scale if is_finite(time_scale) else 0.05, 0.0, 1.0)
	var now_usec := Time.get_ticks_usec()
	var end_usec := now_usec + int(clamped_dur * 1_000_000.0)
	if _global_hitstop_owners.is_empty():
		var cur_scale := Engine.time_scale
		_global_base_time_scale = cur_scale if is_finite(cur_scale) and cur_scale > 0.0 else 1.0
	_hitstop_active = true
	_hitstop_end_usec = maxi(_hitstop_end_usec, end_usec)
	_global_hitstop_owners[get_instance_id()] = clamped_scale
	_recompute_hitstop_time_scale()


func is_hitstop_active() -> bool:
	return _hitstop_active


func clear_hitstop() -> void:
	var owner_id := get_instance_id()
	if _hitstop_active or _global_hitstop_owners.has(owner_id):
		_global_hitstop_owners.erase(owner_id)
		_hitstop_active = false
		_hitstop_end_usec = 0
		_recompute_hitstop_time_scale()


## Eye-safe exposure flash (magnesium / lightning / scare beat), capped below harsh whiteout.
func flash_exposure(
	intensity: float = 0.72,
	decay_sec: float = 0.35,
	tint: Color = Color(1.0, 0.96, 0.88, 1.0)
) -> void:
	if not is_finite(intensity) or intensity <= 0.0:
		return
	# Cap to eye-safe warm ivory intensity
	_flash_amount = maxf(_flash_amount, clampf(intensity, 0.0, 0.82))
	var safe_decay := clampf(decay_sec if is_finite(decay_sec) else 0.35, 0.05, 2.5)
	_flash_decay_rate = _flash_amount / safe_decay
	_flash_tint = Color(
		clampf(tint.r, 0.0, 1.0),
		clampf(tint.g, 0.0, 1.0),
		clampf(tint.b, 0.0, 1.0),
		clampf(tint.a, 0.0, 1.0)
	)
	_apply_flash_visual()


func get_flash_amount() -> float:
	return _flash_amount


func _apply_flash_visual() -> void:
	var atmo: Node = _get_atmosphere()
	if atmo != null and atmo.has_method("set_exposure_flash"):
		atmo.call("set_exposure_flash", _flash_amount, _flash_tint)
		return
	if _flash_amount > 0.001:
		if _fallback_flash_layer == null:
			_fallback_flash_layer = CanvasLayer.new()
			_fallback_flash_layer.name = "Pilot2DExposureFlashLayer"
			_fallback_flash_layer.layer = 90
			add_child(_fallback_flash_layer)
			_fallback_flash_rect = ColorRect.new()
			_fallback_flash_rect.set_anchors_preset(Control.PRESET_FULL_RECT)
			_fallback_flash_rect.mouse_filter = Control.MOUSE_FILTER_IGNORE
			_fallback_flash_layer.add_child(_fallback_flash_rect)
		_fallback_flash_rect.color = Color(_flash_tint.r, _flash_tint.g, _flash_tint.b, _flash_amount * 0.52)
		_fallback_flash_rect.visible = true
	elif _fallback_flash_rect != null:
		_fallback_flash_rect.visible = false


## One-call impact punch coordinating hitstop + camera kick + trauma + hit-flash + squash + VFX.
func impact_punch(
	target_node: Node2D,
	world_pos: Vector2,
	direction: Vector2 = Vector2.RIGHT,
	intensity: float = 0.75,
	vfx_parent: Node2D = null
) -> void:
	var power := clampf(intensity if is_finite(intensity) else 0.75, 0.1, 1.5)
	var dir := direction.normalized() if direction.length_squared() > 0.0001 else Vector2.RIGHT

	trigger_hitstop(0.04 + 0.045 * power, 0.04)

	var cam: Node = _get_camera_rig()
	if cam != null:
		if cam.has_method("add_trauma"):
			cam.call("add_trauma", 0.32 * power)
		if cam.has_method("kick"):
			cam.call("kick", dir, 14.0 * power)

	if target_node != null and is_instance_valid(target_node):
		var orig_scale := target_node.scale
		var squash_scale := Vector2(orig_scale.x * (1.0 + 0.16 * power), orig_scale.y * (1.0 - 0.14 * power))
		if target_node.is_inside_tree():
			var tw := target_node.create_tween()
			tw.tween_property(target_node, "scale", squash_scale, 0.04).set_trans(Tween.TRANS_QUAD).set_ease(Tween.EASE_OUT)
			tw.tween_property(target_node, "scale", orig_scale, 0.16).set_trans(Tween.TRANS_ELASTIC).set_ease(Tween.EASE_OUT)

		var sprite := target_node as Sprite2D
		if sprite != null and sprite.material is ShaderMaterial:
			var smat := sprite.material as ShaderMaterial
			smat.set_shader_parameter("flash_amount", clampf(0.85 * power, 0.0, 1.0))
			if sprite.is_inside_tree():
				var ftw := sprite.create_tween()
				ftw.tween_method(
					func(v: float) -> void:
						if is_instance_valid(smat):
							smat.set_shader_parameter("flash_amount", v),
					clampf(0.85 * power, 0.0, 1.0),
					0.0,
					0.14
				)

	if vfx_parent != null and is_instance_valid(vfx_parent):
		var vfx_script := _get_vfx_script()
		if vfx_script != null:
			vfx_script.call("spawn_impact_ring", vfx_parent, world_pos, Color(1.0, 0.88, 0.56, 0.92), 54.0 + 28.0 * power, 0.24)
			vfx_script.call("spawn_spark_burst", vfx_parent, world_pos, dir, Color(1.0, 0.86, 0.46, 1.0), int(10 + 8 * power), 240.0 + 120.0 * power)


func _process(delta: float) -> void:
	if _hitstop_active and Time.get_ticks_usec() >= _hitstop_end_usec:
		clear_hitstop()

	if _flash_amount > 0.0:
		var raw_dt := delta / maxf(Engine.time_scale, 0.01)
		var safe_dt := clampf(raw_dt if is_finite(raw_dt) else 0.0, 0.0, 0.1)
		_flash_amount = maxf(0.0, _flash_amount - _flash_decay_rate * safe_dt)
		_apply_flash_visual()


func _exit_tree() -> void:
	clear_hitstop()
	_flash_amount = 0.0
	_apply_flash_visual()


func _notification(what: int) -> void:
	if what == NOTIFICATION_PREDELETE:
		clear_hitstop()
