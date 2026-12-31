class_name Pilot2DPortraitStage2D
extends Control

## Lightweight narrative portrait stage: spring slide-in/out, subtle idle micro-breath,
## startled horizontal damped jolt, and active-speaker highlight with gentle listener dim.
## Enforces MOUSE_FILTER_IGNORE so world clicks are never swallowed.

@export var slide_offset_px: float = 120.0
@export var breath_amplitude_px: float = 3.5
@export var breath_speed: float = 1.8
@export var active_tint: Color = Color(1.0, 1.0, 1.0, 1.0)
@export var dimmed_tint: Color = Color(0.58, 0.56, 0.62, 0.92)

var _slots: Dictionary = {}
var _active_slot: StringName = &""
var _time: float = 0.0


func _ready() -> void:
	mouse_filter = Control.MOUSE_FILTER_IGNORE
	set_anchors_preset(Control.PRESET_FULL_RECT)


func set_slot(slot_id: StringName, texture: Texture2D, side: StringName = &"left", base_pos: Vector2 = Vector2.ZERO) -> TextureRect:
	var entry: Dictionary = _slots.get(slot_id, {})
	var rect: TextureRect = entry.get("node", null)
	if rect == null:
		rect = TextureRect.new()
		rect.name = "Portrait_%s" % String(slot_id)
		rect.mouse_filter = Control.MOUSE_FILTER_IGNORE
		rect.expand_mode = TextureRect.EXPAND_FIT_HEIGHT_PROPORTIONAL
		rect.stretch_mode = TextureRect.STRETCH_KEEP_ASPECT_CENTERED
		add_child(rect)

	rect.texture = texture
	if texture != null:
		var tex_size := texture.get_size()
		if tex_size.x > 0.0 and tex_size.y > 0.0:
			rect.custom_minimum_size = tex_size
			rect.size = tex_size
	var side_sign := -1.0 if side == &"left" else 1.0
	var hidden_x := base_pos.x + side_sign * slide_offset_px
	_slots[slot_id] = {
		"node": rect,
		"side": side,
		"side_sign": side_sign,
		"base_pos": base_pos,
		"shown": entry.get("shown", false),
		"slide_x": entry.get("slide_x", hidden_x),
		"slide_vel": 0.0,
		"jolt_x": 0.0,
		"jolt_vel": 0.0,
		"phase": float(_slots.size()) * 1.37,
		"alpha": 1.0 if entry.get("shown", false) else 0.0,
	}
	rect.position = Vector2(_slots[slot_id]["slide_x"], base_pos.y)
	rect.modulate = Color(active_tint.r, active_tint.g, active_tint.b, _slots[slot_id]["alpha"])
	return rect


func show_speaker(slot_id: StringName, highlight: bool = true) -> void:
	if not _slots.has(slot_id):
		return
	var entry: Dictionary = _slots[slot_id]
	entry["shown"] = true
	if highlight:
		_active_slot = slot_id


func hide_speaker(slot_id: StringName) -> void:
	if not _slots.has(slot_id):
		return
	var entry: Dictionary = _slots[slot_id]
	entry["shown"] = false
	if _active_slot == slot_id:
		_active_slot = &""


func set_active_speaker(slot_id: StringName) -> void:
	_active_slot = slot_id
	if _slots.has(slot_id):
		_slots[slot_id]["shown"] = true


func jolt(slot_id: StringName, intensity: float = 1.0) -> void:
	if not _slots.has(slot_id):
		return
	var p := clampf(intensity if is_finite(intensity) else 1.0, 0.1, 3.0)
	var entry: Dictionary = _slots[slot_id]
	var dir: float = -float(entry["side_sign"])
	entry["jolt_vel"] = float(entry["jolt_vel"]) + dir * 420.0 * p


func get_active_speaker() -> StringName:
	return _active_slot


func step(dt: float) -> void:
	if not is_finite(dt) or dt <= 0.0:
		return
	var h := clampf(dt, 0.0, 0.05)
	_time += h

	for slot_key in _slots.keys():
		var slot_id: StringName = slot_key
		var entry: Dictionary = _slots[slot_id]
		var rect: TextureRect = entry["node"]
		if not is_instance_valid(rect):
			continue
		var base_pos: Vector2 = entry["base_pos"]
		var side_sign: float = entry["side_sign"]
		var is_shown: bool = entry["shown"]

		# Spring slide-in / slide-out
		var target_x: float = base_pos.x if is_shown else base_pos.x + side_sign * slide_offset_px
		var sx: float = entry["slide_x"]
		var sv: float = entry["slide_vel"]
		var s_accel: float = (target_x - sx) * 180.0 - sv * 19.0
		sv += s_accel * h
		sx += sv * h
		entry["slide_x"] = sx
		entry["slide_vel"] = sv

		# Damped horizontal startled jolt
		var jx: float = entry["jolt_x"]
		var jv: float = entry["jolt_vel"]
		var j_accel: float = -jx * 320.0 - jv * 18.0
		jv += j_accel * h
		jx += jv * h
		entry["jolt_x"] = jx
		entry["jolt_vel"] = jv

		# Subtle idle micro-breath
		var breath_y: float = sin(_time * breath_speed + float(entry["phase"])) * breath_amplitude_px
		rect.position = Vector2(sx + jx, base_pos.y + breath_y)

		# Smooth alpha & active-speaker highlight vs gentle listener dim
		var target_alpha: float = 1.0 if is_shown else 0.0
		var cur_alpha: float = entry["alpha"]
		cur_alpha = lerpf(cur_alpha, target_alpha, 1.0 - exp(-10.0 * h))
		entry["alpha"] = cur_alpha

		var is_active: bool = (_active_slot == slot_id) or (_active_slot == &"")
		var target_tint: Color = active_tint if is_active else dimmed_tint
		var blended: Color = rect.modulate.lerp(Color(target_tint.r, target_tint.g, target_tint.b, cur_alpha), 1.0 - exp(-12.0 * h))
		blended.a = cur_alpha
		rect.modulate = blended


func _process(delta: float) -> void:
	step(delta)
