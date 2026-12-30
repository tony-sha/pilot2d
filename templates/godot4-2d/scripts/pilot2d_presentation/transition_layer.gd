class_name Pilot2DTransitionLayer
extends CanvasLayer

## Full-screen procedural shader transition layer (fade, iris, cinema_wipe, ink_dissolve)
## plus toggleable cinematic letterbox bars. Zero hint_screen_texture passes.

const TRANSITION_SHADER_FILE := "pilot2d_transition.gdshader"
const TRANSITION_SHADER_PATH := "res://shaders/pilot2d_transition.gdshader"

const MODE_MAP := {
	&"fade": 0,
	&"iris": 1,
	&"cinema_wipe": 2,
	&"ink_dissolve": 3,
}

@export var layer_index: int = 95

var _rect: ColorRect = null
var _mat: ShaderMaterial = null
var _top_bar: ColorRect = null
var _bottom_bar: ColorRect = null
var _tween: Tween = null
var _letterbox_tween: Tween = null
var _progress: float = 0.0
var _letterbox_active: bool = false


func _ready() -> void:
	layer = layer_index
	_ensure_nodes()


func _resolve_transition_shader_path() -> String:
	var script_obj: Script = get_script() as Script
	var base_dir := script_obj.resource_path.get_base_dir() if script_obj != null else ""
	if not base_dir.is_empty():
		var candidates := [
			base_dir.path_join("../../shaders").path_join(TRANSITION_SHADER_FILE),
			base_dir.path_join("../shaders").path_join(TRANSITION_SHADER_FILE),
			base_dir.path_join("shaders").path_join(TRANSITION_SHADER_FILE),
		]
		for cand in candidates:
			var norm := String(cand).simplify_path()
			if ResourceLoader.exists(norm):
				return norm
	return TRANSITION_SHADER_PATH


func _ensure_nodes() -> void:
	if _rect == null:
		_rect = ColorRect.new()
		_rect.name = "Pilot2DTransitionRect"
		_rect.set_anchors_preset(Control.PRESET_FULL_RECT)
		_rect.mouse_filter = Control.MOUSE_FILTER_IGNORE
		_rect.color = Color(1.0, 1.0, 1.0, 1.0)
		var shader_path := _resolve_transition_shader_path()
		var shader := load(shader_path) as Shader if ResourceLoader.exists(shader_path) else null
		if shader != null:
			_mat = ShaderMaterial.new()
			_mat.shader = shader
			_mat.set_shader_parameter("progress", 0.0)
			_rect.material = _mat
		add_child(_rect)
		_rect.visible = false

	if _top_bar == null:
		_top_bar = ColorRect.new()
		_top_bar.name = "Pilot2DLetterboxTop"
		_top_bar.color = Color(0.03, 0.03, 0.04, 1.0)
		_top_bar.mouse_filter = Control.MOUSE_FILTER_IGNORE
		_top_bar.anchor_left = 0.0
		_top_bar.anchor_right = 1.0
		_top_bar.anchor_top = 0.0
		_top_bar.anchor_bottom = 0.0
		_top_bar.offset_bottom = 0.0
		add_child(_top_bar)

	if _bottom_bar == null:
		_bottom_bar = ColorRect.new()
		_bottom_bar.name = "Pilot2DLetterboxBottom"
		_bottom_bar.color = Color(0.03, 0.03, 0.04, 1.0)
		_bottom_bar.mouse_filter = Control.MOUSE_FILTER_IGNORE
		_bottom_bar.anchor_left = 0.0
		_bottom_bar.anchor_right = 1.0
		_bottom_bar.anchor_top = 1.0
		_bottom_bar.anchor_bottom = 1.0
		_bottom_bar.offset_top = 0.0
		add_child(_bottom_bar)


func get_progress() -> float:
	return _progress


func is_letterbox_active() -> bool:
	return _letterbox_active


func set_progress(progress: float, mode: StringName = &"iris", center_uv: Vector2 = Vector2(0.5, 0.5)) -> void:
	_ensure_nodes()
	_progress = clampf(progress if is_finite(progress) else 0.0, 0.0, 1.0)
	var mode_id: int = MODE_MAP.get(mode, 1)
	if _mat != null:
		_mat.set_shader_parameter("transition_mode", mode_id)
		_mat.set_shader_parameter("progress", _progress)
		_mat.set_shader_parameter("center_uv", center_uv)
		var vp := get_viewport()
		if vp != null:
			var sz := vp.get_visible_rect().size
			if sz.y > 0.0:
				_mat.set_shader_parameter("aspect_ratio", clampf(sz.x / sz.y, 0.25, 4.0))
	_rect.visible = _progress > 0.001
	_rect.mouse_filter = Control.MOUSE_FILTER_STOP if _progress >= 0.99 else Control.MOUSE_FILTER_IGNORE


func transition_to(
	target_progress: float,
	mode: StringName = &"iris",
	duration_sec: float = 0.45,
	center_uv: Vector2 = Vector2(0.5, 0.5)
) -> void:
	_ensure_nodes()
	if _tween != null and _tween.is_valid():
		_tween.kill()
		_tween = null
	var dst := clampf(target_progress if is_finite(target_progress) else 0.0, 0.0, 1.0)
	if duration_sec <= 0.001 or not is_inside_tree():
		set_progress(dst, mode, center_uv)
		return
	var start_val := _progress
	_tween = create_tween()
	_tween.set_trans(Tween.TRANS_CUBIC)
	_tween.set_ease(Tween.EASE_IN_OUT)
	_tween.tween_method(
		func(v: float) -> void:
			set_progress(v, mode, center_uv),
		start_val,
		dst,
		duration_sec
	)


func set_letterbox(active: bool, duration_sec: float = 0.35, bar_height_px: float = 72.0) -> void:
	_ensure_nodes()
	_letterbox_active = active
	var target_h := clampf(bar_height_px, 0.0, 240.0) if active else 0.0
	if _letterbox_tween != null and _letterbox_tween.is_valid():
		_letterbox_tween.kill()
		_letterbox_tween = null
	if duration_sec <= 0.001 or not is_inside_tree():
		_top_bar.offset_bottom = target_h
		_bottom_bar.offset_top = -target_h
		return
	_letterbox_tween = create_tween()
	_letterbox_tween.set_parallel(true)
	_letterbox_tween.set_trans(Tween.TRANS_CUBIC)
	_letterbox_tween.set_ease(Tween.EASE_OUT)
	_letterbox_tween.tween_property(_top_bar, "offset_bottom", target_h, duration_sec)
	_letterbox_tween.tween_property(_bottom_bar, "offset_top", -target_h, duration_sec)
