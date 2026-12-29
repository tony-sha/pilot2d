class_name Pilot2DQuadrupedRig
extends Node

## Reusable 2D cutout quadruped puppet rig (100% genre-agnostic):
## - Asymmetric 60fps gait (60% grounded stance sweep / 40% parabolic swing lift)
## - Configurable gait presets ("walk", "trot", "run", "stalk") with exact footstep_planted signal
## - Traveling S-wave secondary motion along tail chains + ear sway
## - 2.5D parabolic arc jump with crouch tuck, airborne stretch, landing squash, and height-decoupled shadow

signal footstep_planted(limb_name: String, world_pos: Vector2)
signal jump_phase_changed(phase: String)
signal jump_landed(landing_pos: Vector2)

const STANCE_FRACTION: float = 0.60
const SWING_FRACTION: float = 0.40

const GAIT_PRESETS: Dictionary = {
	"walk": {
		"cycle_hz": 1.35,
		"stride_x": 16.0,
		"step_height": 9.0,
		"hip_swing_rad": 0.34,
		"body_bob": 3.0,
		"phases": { "fl": 0.0, "br": 0.25, "fr": 0.5, "bl": 0.75 },
	},
	"trot": {
		"cycle_hz": 2.05,
		"stride_x": 22.0,
		"step_height": 13.0,
		"hip_swing_rad": 0.46,
		"body_bob": 5.0,
		"phases": { "fl": 0.0, "br": 0.0, "fr": 0.5, "bl": 0.5 },
	},
	"run": {
		"cycle_hz": 2.85,
		"stride_x": 28.0,
		"step_height": 18.0,
		"hip_swing_rad": 0.62,
		"body_bob": 7.5,
		"phases": { "fl": 0.0, "fr": 0.14, "bl": 0.52, "br": 0.66 },
	},
	"stalk": {
		"cycle_hz": 0.85,
		"stride_x": 12.0,
		"step_height": 5.0,
		"hip_swing_rad": 0.24,
		"body_bob": 1.5,
		"phases": { "fl": 0.0, "br": 0.25, "fr": 0.5, "bl": 0.75 },
	},
}

@export var default_preset: String = "trot"
@export var ref_speed: float = 180.0
@export var body_lean_rad: float = 0.08
@export var shadow_min_scale: float = 0.45
@export var shadow_min_alpha: float = 0.25
@export var crouch_squash: Vector2 = Vector2(1.18, 0.78)
@export var air_stretch: Vector2 = Vector2(0.86, 1.18)
@export var land_squash: Vector2 = Vector2(1.22, 0.78)
@export var landing_hold_time: float = 0.10
## Optional max horizontal shoulder-pivot swing offset (px) relative to each limb's rest position.x.
## Values < 0.0 (default) or non-finite (NAN/INF) disable clamping; 0.0 locks limbs to pure rotational pivots.
@export var shoulder_max_offset_x: float = -1.0

var _limbs: Dictionary = {}
var _body: Node2D = null
var _shadow: Node2D = null
var _tail_segments: Array[Dictionary] = []
var _ears: Array[Dictionary] = []

var _base_body_pos: Vector2 = Vector2.ZERO
var _base_body_rot: float = 0.0
var _base_body_scale: Vector2 = Vector2.ONE
var _base_shadow_scale: Vector2 = Vector2.ONE
var _base_shadow_alpha: float = 1.0

var _preset_name: String = "trot"
var _gait_phase: float = 0.0
var _secondary_phase: float = 0.0
var _limb_states: Dictionary = {}
var _tail_config: Dictionary = {
	"wave_hz": 2.2,
	"wave_amp_deg": 14.0,
	"phase_lag": 0.75,
	"velocity_lag": 0.0020,
	"max_angle_deg": 32.0,
}
var _ear_config: Dictionary = {
	"sway_hz": 1.8,
	"sway_amp_deg": 8.0,
	"velocity_lag": 0.0018,
	"max_angle_deg": 24.0,
}

var _jump_phase: String = "IDLE"
var _jump_from: Vector2 = Vector2.ZERO
var _jump_to: Vector2 = Vector2.ZERO
var _jump_arc_height: float = 96.0
var _jump_duration: float = 0.42
var _jump_crouch_time: float = 0.08
var _jump_elapsed: float = 0.0
var _jump_height: float = 0.0

func _ready() -> void:
	if GAIT_PRESETS.has(default_preset):
		_preset_name = default_preset

## Bind limb pivot Node2D dictionary (keys: "fl", "fr", "bl", "br"), optional body & ground shadow.
func bind_limbs(limbs: Dictionary, body_node: Node2D = null, shadow_node: Node2D = null) -> void:
	_restore_base_transforms()
	_limbs.clear()
	_limb_states.clear()

	for key in ["fl", "fr", "bl", "br"]:
		if limbs.has(key):
			var raw_node = limbs[key]
			if raw_node != null and is_instance_valid(raw_node) and raw_node is Node2D:
				var node: Node2D = raw_node as Node2D
				_limbs[key] = {
					"node": node,
					"base_pos": node.position,
					"base_rot": node.rotation,
					"base_scale": node.scale,
				}
				_limb_states[key] = { "stance": true, "lift": 0.0, "offset_x": 0.0, "phase": 0.0 }

	_body = body_node if (body_node != null and is_instance_valid(body_node)) else null
	if _body != null:
		_base_body_pos = _body.position
		_base_body_rot = _body.rotation
		_base_body_scale = _body.scale

	_shadow = shadow_node if (shadow_node != null and is_instance_valid(shadow_node)) else null
	if _shadow != null:
		_base_shadow_scale = _shadow.scale
		_base_shadow_alpha = _shadow.modulate.a

	set_gait_preset(_preset_name)

## Bind ordered tail segments (root -> tip) for traveling S-wave secondary motion.
func bind_tail_chain(segments: Array[Node2D], config: Dictionary = {}) -> void:
	_restore_tail()
	_tail_segments.clear()
	for seg in segments:
		if seg != null and is_instance_valid(seg):
			_tail_segments.append({
				"node": seg,
				"base_rot": seg.rotation,
				"angle": 0.0,
			})
	for k in config.keys():
		_tail_config[k] = config[k]

## Bind ear pivot Node2D references for velocity flop & subtle idle sway.
func bind_ears(ear_nodes: Array[Node2D], config: Dictionary = {}) -> void:
	_restore_ears()
	_ears.clear()
	for ear in ear_nodes:
		if ear != null and is_instance_valid(ear):
			_ears.append({
				"node": ear,
				"base_rot": ear.rotation,
				"angle": 0.0,
			})
	for k in config.keys():
		_ear_config[k] = config[k]

## Select active quadruped gait preset ("walk", "trot", "run", "stalk").
func set_gait_preset(preset_name: String) -> void:
	if not GAIT_PRESETS.has(preset_name):
		return
	_preset_name = preset_name

func get_gait_preset() -> String:
	return _preset_name

## Advance asymmetric 60% stance / 40% swing gait, traveling tail S-wave, and ear sway.
func update_gait(velocity: Vector2, delta: float) -> Dictionary:
	var dt := clampf(delta, 0.0, 0.05) if (is_finite(delta) and delta > 0.0) else 0.0
	var preset: Dictionary = GAIT_PRESETS.get(_preset_name, GAIT_PRESETS["trot"])
	var vx := velocity.x if is_finite(velocity.x) else 0.0
	var vy := velocity.y if is_finite(velocity.y) else 0.0
	var safe_vel := Vector2(vx, vy)
	var speed := absf(vx)
	var dir := 1.0 if vx >= 0.0 else -1.0
	var speed_ratio := clampf(speed / maxf(1.0, ref_speed), 0.0, 2.0)

	var cycle_hz := float(preset["cycle_hz"]) * (0.45 + 0.55 * speed_ratio) if speed > 4.0 else 0.0
	var prev_gait := _gait_phase
	_gait_phase = fposmod(_gait_phase + dt * cycle_hz, 1.0)
	_secondary_phase += dt * TAU

	var stride_x := float(preset["stride_x"]) * clampf(speed_ratio, 0.35, 1.35)
	var step_height := float(preset["step_height"]) * clampf(speed_ratio, 0.35, 1.35)
	var hip_swing := float(preset["hip_swing_rad"]) * clampf(speed_ratio, 0.35, 1.35)
	var body_bob := float(preset["body_bob"]) * clampf(speed_ratio, 0.0, 1.25)
	var phases: Dictionary = preset["phases"]

	var planted_this_step: Array[String] = []
	var airborne := _jump_phase == "AIRBORNE"

	for key in _limbs.keys():
		var info: Dictionary = _limbs[key]
		var raw_node = info.get("node", null)
		if raw_node == null or not is_instance_valid(raw_node):
			continue
		var node: Node2D = raw_node as Node2D
		var base_pos: Vector2 = info["base_pos"]
		var base_rot: float = float(info["base_rot"])
		var p_offset := float(phases.get(key, 0.0))

		if airborne:
			# Tuck / reach legs gracefully during jump arc
			var front_reach := -0.45 if key.begins_with("f") else 0.45
			node.position = base_pos + Vector2(0.0, -step_height * 0.45)
			node.rotation = base_rot + front_reach * dir
			_limb_states[key] = { "stance": false, "lift": step_height * 0.45, "offset_x": 0.0, "phase": 0.8 }
			continue

		if speed <= 4.0:
			node.position = base_pos
			node.rotation = base_rot
			_limb_states[key] = { "stance": true, "lift": 0.0, "offset_x": 0.0, "phase": 0.0 }
			continue

		var prev_p := fposmod(prev_gait + p_offset, 1.0)
		var p := fposmod(_gait_phase + p_offset, 1.0)
		var in_stance := p < STANCE_FRACTION
		var offset_x := 0.0
		var lift := 0.0
		var rot := 0.0

		if in_stance:
			# 60% stance phase: grounded foot sweeps linearly backward matching ground speed (0 lift!)
			var u := p / STANCE_FRACTION
			offset_x = lerpf(stride_x * 0.5, -stride_x * 0.5, u) * dir
			lift = 0.0
			rot = lerpf(-hip_swing, hip_swing, u) * dir
		else:
			# 40% swing phase: smooth parabolic foot lift sweeping forward to next plant point
			var u := (p - STANCE_FRACTION) / SWING_FRACTION
			offset_x = lerpf(-stride_x * 0.5, stride_x * 0.5, u) * dir
			lift = sin(PI * u) * step_height
			rot = lerpf(hip_swing, -hip_swing, u) * dir

		if not is_nan(shoulder_max_offset_x) and not is_inf(shoulder_max_offset_x) and shoulder_max_offset_x >= 0.0:
			offset_x = clampf(offset_x, -shoulder_max_offset_x, shoulder_max_offset_x)

		node.position = Vector2(base_pos.x + offset_x, base_pos.y - lift)
		node.rotation = base_rot + rot
		_limb_states[key] = {
			"stance": in_stance,
			"lift": lift,
			"offset_x": offset_x,
			"phase": p,
		}

		# Emit footstep_planted strictly on swing -> stance wrap across 0.0
		if p < prev_p and in_stance:
			var world_pos := node.global_position if node.is_inside_tree() else node.position
			planted_this_step.append(key)
			footstep_planted.emit(key, world_pos)

	# Body bob & lean (when not overridden by arc jump)
	if _body != null and is_instance_valid(_body) and _jump_phase == "IDLE":
		var bob := -absf(sin(_gait_phase * TAU)) * body_bob if speed > 4.0 else sin(_secondary_phase * 0.7) * 1.2
		_body.position = Vector2(_base_body_pos.x, _base_body_pos.y + bob)
		_body.rotation = _base_body_rot + clampf(vx / maxf(1.0, ref_speed), -1.0, 1.0) * body_lean_rad
		var breath := sin(_secondary_phase * 0.7) * 0.015 if speed <= 4.0 else 0.0
		_body.scale = Vector2(_base_body_scale.x * (1.0 - breath * 0.5), _base_body_scale.y * (1.0 + breath))

	_update_tail_and_ears(safe_vel, speed_ratio, dt)

	return {
		"preset": _preset_name,
		"phase": _gait_phase,
		"planted": planted_this_step,
		"speed_ratio": speed_ratio,
	}

func _update_tail_and_ears(velocity: Vector2, speed_ratio: float, dt: float) -> void:
	var wave_hz := float(_tail_config.get("wave_hz", 2.2)) * (0.65 + 0.55 * speed_ratio)
	var amp_rad := deg_to_rad(float(_tail_config.get("wave_amp_deg", 14.0)))
	var phase_lag := float(_tail_config.get("phase_lag", 0.75))
	var tail_vel_lag := float(_tail_config.get("velocity_lag", 0.0020))
	var tail_max := deg_to_rad(float(_tail_config.get("max_angle_deg", 32.0)))

	for i in range(_tail_segments.size() - 1, -1, -1):
		var seg_info: Dictionary = _tail_segments[i]
		var raw_node = seg_info.get("node", null)
		if raw_node == null or not is_instance_valid(raw_node):
			_tail_segments.remove_at(i)
			continue
		var node: Node2D = raw_node as Node2D
		var gain := 0.65 + 0.35 * float(i)
		var wave := sin(_secondary_phase * wave_hz - float(i) * phase_lag) * amp_rad * gain
		var lag := -velocity.x * tail_vel_lag * (0.5 + 0.25 * float(i))
		var target := clampf(wave + lag, -tail_max, tail_max)
		var curr := lerpf(float(seg_info["angle"]), target, minf(1.0, dt * 12.0 if dt > 0.0 else 1.0))
		seg_info["angle"] = curr
		node.rotation = float(seg_info["base_rot"]) + curr

	var ear_hz := float(_ear_config.get("sway_hz", 1.8))
	var ear_amp := deg_to_rad(float(_ear_config.get("sway_amp_deg", 8.0)))
	var ear_lag := float(_ear_config.get("velocity_lag", 0.0018))
	var ear_max := deg_to_rad(float(_ear_config.get("max_angle_deg", 24.0)))

	for i in range(_ears.size() - 1, -1, -1):
		var ear_info: Dictionary = _ears[i]
		var raw_ear = ear_info.get("node", null)
		if raw_ear == null or not is_instance_valid(raw_ear):
			_ears.remove_at(i)
			continue
		var node: Node2D = raw_ear as Node2D
		var sway := sin(_secondary_phase * ear_hz + float(i) * 0.9) * ear_amp * (0.4 + 0.6 * speed_ratio)
		var lag := -velocity.x * ear_lag
		var target := clampf(sway + lag, -ear_max, ear_max)
		var curr := lerpf(float(ear_info["angle"]), target, minf(1.0, dt * 14.0 if dt > 0.0 else 1.0))
		ear_info["angle"] = curr
		node.rotation = float(ear_info["base_rot"]) + curr

## Begin a 2.5D parabolic surface vault jump with crouch anticipation and height-decoupled shadow.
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
		_apply_body_jump(0.0, crouch_squash)
	else:
		_set_jump_phase("AIRBORNE")
		_apply_body_jump(0.0, air_stretch)
	_apply_shadow_pose(_jump_from, 0.0)

## Advance the active 2.5D surface vault jump deterministically.
func step_jump(delta: float) -> Dictionary:
	var dt := clampf(delta, 0.0, 0.1) if is_finite(delta) else 0.0
	if _jump_phase == "IDLE":
		return {
			"active": false,
			"phase": "IDLE",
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
		_jump_height = 0.0
		_apply_body_jump(0.0, Vector2.ONE.lerp(crouch_squash, sin(t_c * PI * 0.5)))
		_apply_shadow_pose(_jump_from, 0.0)
		return { "active": true, "phase": "CROUCH", "height": 0.0, "progress": 0.0, "world_pos": _jump_from }

	if _jump_elapsed < air_end:
		if _jump_phase != "AIRBORNE":
			_set_jump_phase("AIRBORNE")
		var u := clampf((_jump_elapsed - air_start) / _jump_duration, 0.0, 1.0)
		var ground_pos := _jump_from.lerp(_jump_to, u)
		_jump_height = 4.0 * u * (1.0 - u) * _jump_arc_height
		var stretch_w := absf(1.0 - 2.0 * u)
		_apply_body_jump(_jump_height, Vector2.ONE.lerp(air_stretch, stretch_w))
		_apply_shadow_pose(ground_pos, _jump_height)
		return { "active": true, "phase": "AIRBORNE", "height": _jump_height, "progress": u, "world_pos": ground_pos }

	if _jump_phase != "LANDING":
		_jump_height = 0.0
		_set_jump_phase("LANDING")
		_apply_body_jump(0.0, land_squash)
		_apply_shadow_pose(_jump_to, 0.0)
		jump_landed.emit(_jump_to)

	if _jump_elapsed >= total_end:
		_jump_height = 0.0
		_apply_body_jump(0.0, Vector2.ONE)
		_apply_shadow_pose(_jump_to, 0.0)
		_set_jump_phase("IDLE")
		return { "active": false, "phase": "IDLE", "height": 0.0, "progress": 1.0, "world_pos": _jump_to }

	var t_l := clampf((_jump_elapsed - air_end) / maxf(0.001, landing_hold_time), 0.0, 1.0)
	_apply_body_jump(0.0, land_squash.lerp(Vector2.ONE, t_l))
	_apply_shadow_pose(_jump_to, 0.0)
	return { "active": true, "phase": "LANDING", "height": 0.0, "progress": 1.0, "world_pos": _jump_to }

func get_limb_state(limb_name: String) -> Dictionary:
	return _limb_states.get(limb_name, {})

func get_jump_phase() -> String:
	return _jump_phase

func is_jumping() -> bool:
	return _jump_phase != "IDLE"

func _set_jump_phase(next_phase: String) -> void:
	if _jump_phase == next_phase:
		return
	_jump_phase = next_phase
	jump_phase_changed.emit(next_phase)

func _apply_body_jump(height: float, squash_scale: Vector2) -> void:
	if _body == null or not is_instance_valid(_body):
		return
	_body.position = Vector2(_base_body_pos.x, _base_body_pos.y - height)
	_body.scale = Vector2(
		_base_body_scale.x * squash_scale.x,
		_base_body_scale.y * squash_scale.y,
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

func _restore_tail() -> void:
	for seg_info in _tail_segments:
		var raw_node = seg_info.get("node", null)
		if raw_node != null and is_instance_valid(raw_node):
			var node: Node2D = raw_node as Node2D
			node.rotation = float(seg_info.get("base_rot", 0.0))

func _restore_ears() -> void:
	for ear_info in _ears:
		var raw_node = ear_info.get("node", null)
		if raw_node != null and is_instance_valid(raw_node):
			var node: Node2D = raw_node as Node2D
			node.rotation = float(ear_info.get("base_rot", 0.0))

func _restore_base_transforms() -> void:
	for info in _limbs.values():
		var raw_node = info.get("node", null)
		if raw_node != null and is_instance_valid(raw_node):
			var node: Node2D = raw_node as Node2D
			node.position = info["base_pos"]
			node.rotation = float(info["base_rot"])
			node.scale = info["base_scale"]
	if _body != null and is_instance_valid(_body):
		_body.position = _base_body_pos
		_body.rotation = _base_body_rot
		_body.scale = _base_body_scale
	if _shadow != null and is_instance_valid(_shadow):
		_shadow.scale = _base_shadow_scale
		var c := _shadow.modulate
		c.a = _base_shadow_alpha
		_shadow.modulate = c
	_restore_tail()
	_restore_ears()

func _exit_tree() -> void:
	_restore_base_transforms()
