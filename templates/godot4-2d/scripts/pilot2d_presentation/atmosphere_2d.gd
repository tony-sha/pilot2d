class_name Pilot2DAtmosphere2D
extends Node2D

## Drop-in 2D cinema atmosphere, mood preset director, soft-bokeh ambient particles,
## dual-channel spotlight dimmer, and 1-line lit-sprite helper (Desktop + WebGL2 safe).

signal mood_changed(mood_name: StringName)

const CINEMA_SHADER_FILE := "pilot2d_cinema_grade.gdshader"
const RIM_SHADER_FILE := "pilot2d_sprite_rim_light.gdshader"
const CINEMA_SHADER_PATH := "res://shaders/pilot2d_cinema_grade.gdshader"
const RIM_SHADER_PATH := "res://shaders/pilot2d_sprite_rim_light.gdshader"

const MOOD_PRESETS := {
	&"noir_amber": {
		"modulate": Color(0.84, 0.78, 0.72, 1.0),
		"exposure": 1.02,
		"contrast": 1.08,
		"saturation": 0.96,
		"filmic_strength": 0.58,
		"shadow_tint": Color(0.08, 0.11, 0.20, 1.0),
		"highlight_tint": Color(1.0, 0.84, 0.56, 1.0),
		"shadow_tint_strength": 0.24,
		"highlight_tint_strength": 0.14,
		"bloom_strength": 0.14,
		"bloom_threshold": 0.88,
		"shaft_strength": 0.12,
		"shaft_color": Color(1.0, 0.82, 0.50, 1.0),
		"shaft_position": 0.26,
		"shaft_width": 0.26,
		"shaft_angle": 0.42,
		"vignette_strength": 0.40,
		"vignette_color": Color(0.03, 0.03, 0.05, 1.0),
		"grain_strength": 0.016,
	},
	&"moonlit_mist": {
		"modulate": Color(0.68, 0.76, 0.92, 1.0),
		"exposure": 1.02,
		"contrast": 1.08,
		"saturation": 0.82,
		"filmic_strength": 0.56,
		"shadow_tint": Color(0.06, 0.10, 0.24, 1.0),
		"highlight_tint": Color(0.76, 0.88, 1.0, 1.0),
		"shadow_tint_strength": 0.30,
		"highlight_tint_strength": 0.18,
		"bloom_strength": 0.14,
		"bloom_threshold": 0.88,
		"shaft_strength": 0.12,
		"shaft_color": Color(0.68, 0.82, 1.0, 1.0),
		"shaft_position": 0.68,
		"shaft_width": 0.28,
		"shaft_angle": -0.38,
		"vignette_strength": 0.44,
		"vignette_color": Color(0.02, 0.04, 0.09, 1.0),
		"grain_strength": 0.018,
	},
	&"warm_storybook": {
		"modulate": Color(1.0, 0.96, 0.88, 1.0),
		"exposure": 1.08,
		"contrast": 1.03,
		"saturation": 1.08,
		"filmic_strength": 0.38,
		"shadow_tint": Color(0.24, 0.16, 0.12, 1.0),
		"highlight_tint": Color(1.0, 0.94, 0.78, 1.0),
		"shadow_tint_strength": 0.12,
		"highlight_tint_strength": 0.16,
		"bloom_strength": 0.12,
		"bloom_threshold": 0.90,
		"shaft_strength": 0.10,
		"shaft_color": Color(1.0, 0.92, 0.70, 1.0),
		"shaft_position": 0.30,
		"shaft_width": 0.34,
		"shaft_angle": 0.48,
		"vignette_strength": 0.24,
		"vignette_color": Color(0.10, 0.07, 0.05, 1.0),
		"grain_strength": 0.012,
	},
	&"crimson_thriller": {
		"modulate": Color(0.86, 0.68, 0.66, 1.0),
		"exposure": 1.04,
		"contrast": 1.18,
		"saturation": 0.90,
		"filmic_strength": 0.68,
		"shadow_tint": Color(0.14, 0.04, 0.07, 1.0),
		"highlight_tint": Color(1.0, 0.72, 0.56, 1.0),
		"shadow_tint_strength": 0.28,
		"highlight_tint_strength": 0.22,
		"bloom_strength": 0.15,
		"bloom_threshold": 0.86,
		"shaft_strength": 0.11,
		"shaft_color": Color(0.95, 0.36, 0.28, 1.0),
		"shaft_position": 0.50,
		"shaft_width": 0.20,
		"shaft_angle": 0.22,
		"vignette_strength": 0.48,
		"vignette_color": Color(0.06, 0.01, 0.02, 1.0),
		"grain_strength": 0.024,
	},
	&"darkroom_safelight": {
		"modulate": Color(0.76, 0.36, 0.34, 1.0),
		"exposure": 0.98,
		"contrast": 1.22,
		"saturation": 0.72,
		"filmic_strength": 0.72,
		"shadow_tint": Color(0.16, 0.02, 0.03, 1.0),
		"highlight_tint": Color(1.0, 0.48, 0.36, 1.0),
		"shadow_tint_strength": 0.38,
		"highlight_tint_strength": 0.28,
		"bloom_strength": 0.16,
		"bloom_threshold": 0.86,
		"shaft_strength": 0.11,
		"shaft_color": Color(0.98, 0.28, 0.22, 1.0),
		"shaft_position": 0.50,
		"shaft_width": 0.30,
		"shaft_angle": 0.10,
		"vignette_strength": 0.56,
		"vignette_color": Color(0.05, 0.01, 0.01, 1.0),
		"grain_strength": 0.028,
	},
}

@export var initial_mood: StringName = &"noir_amber"
@export var grade_layer_index: int = 80

var current_mood: StringName = &"noir_amber"
var _modulate_node: CanvasModulate = null
var _grade_layer: CanvasLayer = null
var _grade_rect: ColorRect = null
var _grade_mat: ShaderMaterial = null
var _mood_tween: Tween = null
var _particle_nodes: Array[CPUParticles2D] = []

static var _cached_bokeh_tex: Texture2D = null
static var _cached_streak_tex: Texture2D = null
static var _cached_script_dir: String = ""


func _init() -> void:
	_cache_script_dir()


func _ready() -> void:
	_cache_script_dir()
	_ensure_nodes()
	apply_mood(initial_mood, 0.0)


static func _resolve_script_dir() -> String:
	if not _cached_script_dir.is_empty():
		return _cached_script_dir
	for entry in ProjectSettings.get_global_class_list():
		if str(entry.get("class", "")) == "Pilot2DAtmosphere2D":
			var dir := str(entry.get("path", "")).get_base_dir()
			if not dir.is_empty():
				_cached_script_dir = dir
				return _cached_script_dir
	var st := get_stack()
	if st.size() > 0:
		var src := str(st[0].get("source", ""))
		if not src.is_empty():
			_cached_script_dir = src.get_base_dir()
	return _cached_script_dir


func _cache_script_dir() -> String:
	var script_obj: Script = get_script() as Script
	var dir := script_obj.resource_path.get_base_dir() if script_obj != null else ""
	if not dir.is_empty():
		_cached_script_dir = dir
	return _resolve_script_dir()


static func _resolve_shader_path_from_dir(base_dir: String, shader_file: String, fallback_path: String) -> String:
	if not base_dir.is_empty():
		var candidates := [
			base_dir.path_join("../../shaders").path_join(shader_file),
			base_dir.path_join("../shaders").path_join(shader_file),
			base_dir.path_join("shaders").path_join(shader_file),
		]
		for cand in candidates:
			var norm := String(cand).simplify_path()
			if ResourceLoader.exists(norm):
				return norm
	return fallback_path


func _get_script_base_dir() -> String:
	return _cache_script_dir()


func _ensure_nodes() -> void:
	if _modulate_node == null:
		_modulate_node = CanvasModulate.new()
		_modulate_node.name = "Pilot2DCanvasModulate"
		add_child(_modulate_node)

	if _grade_layer == null:
		_grade_layer = CanvasLayer.new()
		_grade_layer.name = "Pilot2DCinemaGradeLayer"
		_grade_layer.layer = grade_layer_index
		add_child(_grade_layer)

	if _grade_rect == null:
		_grade_rect = ColorRect.new()
		_grade_rect.name = "Pilot2DCinemaGradeRect"
		_grade_rect.set_anchors_preset(Control.PRESET_FULL_RECT)
		_grade_rect.mouse_filter = Control.MOUSE_FILTER_IGNORE
		_grade_rect.color = Color(1.0, 1.0, 1.0, 1.0)
		var shader_path := _resolve_shader_path_from_dir(_get_script_base_dir(), CINEMA_SHADER_FILE, CINEMA_SHADER_PATH)
		var shader := load(shader_path) as Shader if ResourceLoader.exists(shader_path) else null
		if shader != null:
			_grade_mat = ShaderMaterial.new()
			_grade_mat.shader = shader
			_grade_rect.material = _grade_mat
		_grade_layer.add_child(_grade_rect)


static func get_available_moods() -> Array[StringName]:
	var names: Array[StringName] = []
	for k in MOOD_PRESETS.keys():
		names.append(k)
	return names


func get_grade_material() -> ShaderMaterial:
	_ensure_nodes()
	return _grade_mat


func apply_mood(mood_name: StringName, blend_sec: float = 0.0) -> bool:
	_ensure_nodes()
	if not MOOD_PRESETS.has(mood_name):
		push_warning("Pilot2DAtmosphere2D: unknown mood '%s'" % String(mood_name))
		return false

	current_mood = mood_name
	var preset: Dictionary = MOOD_PRESETS[mood_name]

	if _mood_tween != null and _mood_tween.is_valid():
		_mood_tween.kill()
		_mood_tween = null

	if blend_sec <= 0.001 or not is_inside_tree():
		_modulate_node.color = preset["modulate"]
		if _grade_mat != null:
			for key in preset.keys():
				if key != "modulate":
					_grade_mat.set_shader_parameter(String(key), preset[key])
	else:
		_mood_tween = create_tween()
		_mood_tween.set_parallel(true)
		_mood_tween.set_trans(Tween.TRANS_SINE)
		_mood_tween.set_ease(Tween.EASE_IN_OUT)
		_mood_tween.tween_property(_modulate_node, "color", preset["modulate"], blend_sec)
		if _grade_mat != null:
			for key in preset.keys():
				if key != "modulate":
					var param_path := "shader_parameter/" + String(key)
					_mood_tween.tween_property(_grade_mat, param_path, preset[key], blend_sec)

	mood_changed.emit(mood_name)
	return true


func set_exposure_flash(amount: float, tint: Color = Color(1.0, 0.96, 0.88, 1.0)) -> void:
	_ensure_nodes()
	if _grade_mat == null:
		return
	var safe_tint := Color(
		clampf(tint.r, 0.0, 1.0),
		clampf(tint.g, 0.0, 1.0),
		clampf(tint.b, 0.0, 1.0),
		clampf(tint.a, 0.0, 1.0)
	)
	_grade_mat.set_shader_parameter("flash_amount", clampf(amount, 0.0, 0.82))
	_grade_mat.set_shader_parameter("flash_tint", safe_tint)


func set_focus_spotlight(
	active: bool,
	screen_uv: Vector2 = Vector2(0.5, 0.5),
	radius: float = 0.26,
	dim_strength: float = 0.55,
	softness: float = 0.22
) -> void:
	_ensure_nodes()
	if _grade_mat == null:
		return
	_grade_mat.set_shader_parameter("focus_strength", clampf(dim_strength, 0.0, 0.85) if active else 0.0)
	_grade_mat.set_shader_parameter("focus_uv", Vector2(clampf(screen_uv.x, 0.0, 1.0), clampf(screen_uv.y, 0.0, 1.0)))
	_grade_mat.set_shader_parameter("focus_radius", clampf(radius, 0.05, 1.0))
	_grade_mat.set_shader_parameter("focus_softness", clampf(softness, 0.02, 0.8))


static func create_soft_bokeh_texture(size: int = 32) -> Texture2D:
	if _cached_bokeh_tex != null and size == 32:
		return _cached_bokeh_tex
	var dim := clampi(size, 8, 128)
	var img := Image.create(dim, dim, false, Image.FORMAT_RGBA8)
	var center := (float(dim) - 1.0) * 0.5
	var inv_r := 1.0 / maxf(center, 1.0)
	for y in range(dim):
		for x in range(dim):
			var d := Vector2(float(x) - center, float(y) - center).length() * inv_r
			var a := clampf(1.0 - d, 0.0, 1.0)
			# Smooth soft bokeh falloff — zero hard square edges
			a = a * a * (3.0 - 2.0 * a)
			img.set_pixel(x, y, Color(1.0, 1.0, 1.0, a))
	var tex := ImageTexture.create_from_image(img)
	if size == 32:
		_cached_bokeh_tex = tex
	return tex


static func create_rain_streak_texture(w: int = 4, h: int = 28) -> Texture2D:
	if _cached_streak_tex != null and w == 4 and h == 28:
		return _cached_streak_tex
	var img := Image.create(w, h, false, Image.FORMAT_RGBA8)
	for y in range(h):
		var vt := float(y) / maxf(float(h - 1), 1.0)
		var va := sin(vt * PI)
		for x in range(w):
			var ht := absf((float(x) / maxf(float(w - 1), 1.0)) * 2.0 - 1.0)
			var ha := clampf(1.0 - ht, 0.0, 1.0)
			img.set_pixel(x, y, Color(1.0, 1.0, 1.0, va * ha))
	var tex := ImageTexture.create_from_image(img)
	if w == 4 and h == 28:
		_cached_streak_tex = tex
	return tex


func add_ambient_particles(
	preset: StringName = &"dust_motes",
	amount: int = 36,
	area_extents: Vector2 = Vector2(680.0, 380.0),
	color_override: Color = Color(0.0, 0.0, 0.0, 0.0)
) -> CPUParticles2D:
	var p := CPUParticles2D.new()
	p.name = "Pilot2DAmbient_%s" % String(preset)
	p.amount = clampi(amount, 4, 240)
	p.preprocess = 2.0
	p.emission_shape = CPUParticles2D.EMISSION_SHAPE_RECTANGLE
	p.emission_rect_extents = area_extents
	p.local_coords = false

	var grad := Gradient.new()
	grad.set_offset(0, 0.0)
	grad.set_color(0, Color(1.0, 1.0, 1.0, 0.0))
	grad.add_point(0.25, Color(1.0, 1.0, 1.0, 0.85))
	grad.add_point(0.75, Color(1.0, 1.0, 1.0, 0.72))
	grad.set_offset(grad.get_point_count() - 1, 1.0)
	grad.set_color(grad.get_point_count() - 1, Color(1.0, 1.0, 1.0, 0.0))
	p.color_ramp = grad

	match preset:
		&"dust_motes":
			p.texture = create_soft_bokeh_texture(32)
			p.lifetime = 6.5
			p.gravity = Vector2(4.0, -5.0)
			p.initial_velocity_min = 6.0
			p.initial_velocity_max = 18.0
			p.direction = Vector2(0.8, -0.4)
			p.spread = 110.0
			p.scale_amount_min = 0.14
			p.scale_amount_max = 0.42
			p.color = Color(1.0, 0.88, 0.64, 0.48)
		&"fireflies":
			p.texture = create_soft_bokeh_texture(32)
			p.lifetime = 5.2
			p.gravity = Vector2(0.0, -2.5)
			p.initial_velocity_min = 12.0
			p.initial_velocity_max = 26.0
			p.spread = 180.0
			p.scale_amount_min = 0.18
			p.scale_amount_max = 0.50
			p.color = Color(1.0, 0.90, 0.46, 0.78)
		&"rain_streaks":
			p.texture = create_rain_streak_texture(4, 28)
			p.lifetime = 1.05
			p.gravity = Vector2(-140.0, 920.0)
			p.initial_velocity_min = 520.0
			p.initial_velocity_max = 720.0
			p.direction = Vector2(-0.18, 1.0)
			p.spread = 4.0
			p.scale_amount_min = 0.75
			p.scale_amount_max = 1.25
			p.color = Color(0.76, 0.86, 1.0, 0.34)
		&"drifting_mist":
			p.texture = create_soft_bokeh_texture(32)
			p.lifetime = 9.0
			p.gravity = Vector2(12.0, 0.0)
			p.initial_velocity_min = 10.0
			p.initial_velocity_max = 24.0
			p.direction = Vector2(1.0, 0.0)
			p.spread = 18.0
			p.scale_amount_min = 2.8
			p.scale_amount_max = 5.2
			p.color = Color(0.84, 0.88, 0.95, 0.08)
		&"petals":
			p.texture = create_soft_bokeh_texture(32)
			p.lifetime = 6.0
			p.gravity = Vector2(18.0, 26.0)
			p.initial_velocity_min = 18.0
			p.initial_velocity_max = 42.0
			p.direction = Vector2(0.8, 0.6)
			p.spread = 45.0
			p.angular_velocity_min = -40.0
			p.angular_velocity_max = 40.0
			p.scale_amount_min = 0.16
			p.scale_amount_max = 0.32
			p.color = Color(0.98, 0.74, 0.78, 0.68)
		_:
			p.texture = create_soft_bokeh_texture(32)
			p.lifetime = 6.0
			p.color = Color(1.0, 0.90, 0.72, 0.42)

	if color_override.a > 0.001:
		p.color = color_override

	add_child(p)
	_particle_nodes.append(p)
	return p


static func attach_lit_sprite(
	sprite: Sprite2D,
	diffuse_tex: Texture2D,
	normal_tex: Texture2D = null,
	rim_color: Color = Color(1.0, 0.84, 0.54, 1.0),
	light_dir: Vector2 = Vector2(-0.78, -0.62),
	rim_strength: float = 0.72
) -> ShaderMaterial:
	if sprite == null:
		return null
	if normal_tex != null:
		var ct := CanvasTexture.new()
		ct.diffuse_texture = diffuse_tex
		ct.normal_texture = normal_tex
		sprite.texture = ct
	else:
		sprite.texture = diffuse_tex

	var mat := ShaderMaterial.new()
	var base_dir := _resolve_script_dir()
	var shader_path := _resolve_shader_path_from_dir(base_dir, RIM_SHADER_FILE, RIM_SHADER_PATH)
	var shader := load(shader_path) as Shader if ResourceLoader.exists(shader_path) else null
	if shader != null:
		mat.shader = shader
		mat.set_shader_parameter("use_normal_map", normal_tex != null)
		if normal_tex != null:
			mat.set_shader_parameter("normal_map", normal_tex)
		mat.set_shader_parameter("rim_color", rim_color)
		mat.set_shader_parameter("rim_strength", rim_strength)
		mat.set_shader_parameter("light_dir", light_dir)
		sprite.material = mat
	return mat


static func set_sprite_focus(
	sprite: Sprite2D,
	amount: float,
	focus_color: Color = Color(0.95, 0.78, 0.42, 1.0)
) -> void:
	if sprite == null:
		return
	var mat := sprite.material as ShaderMaterial
	if mat == null:
		return
	mat.set_shader_parameter("focus_amount", clampf(amount, 0.0, 1.0))
	mat.set_shader_parameter("focus_color", focus_color)
