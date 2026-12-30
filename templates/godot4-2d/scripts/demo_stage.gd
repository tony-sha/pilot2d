extends Node2D

## Generic 6-checkpoint stylized 2D reference stage for pilot2d verification.
## Palette and accent hue ranges are loaded dynamically from pilot2d/demo-art-bible.json.

const VIEW_W := 1920.0
const VIEW_H := 1080.0
const CameraTrauma2DScript := preload("res://scripts/pilot2d_feel/camera_trauma_2d.gd")
const Spring2DScript := preload("res://scripts/pilot2d_feel/spring2d.gd")

var _art_bible: Dictionary = {}
var _tone_dark := Color(0.06, 0.07, 0.09, 1.0)
var _tone_mid_dark := Color(0.14, 0.16, 0.20, 1.0)
var _tone_mid_light := Color(0.73, 0.70, 0.64, 1.0)
var _tone_light := Color(0.92, 0.89, 0.84, 1.0)
var _accent_1 := Color(0.78, 0.16, 0.22, 1.0)
var _accent_2 := Color(0.88, 0.66, 0.22, 1.0)

var _scene_id: String = "stage_a"
var _seed: int = 1001
var _pre_unlock_all: bool = false
var _time_elapsed: float = 0.0
var _ripple_progress: float = 0.0
var _ripple_active: bool = false

var _canvas_mod: CanvasModulate
var _key_light: PointLight2D
var _fill_light: PointLight2D
var _medallion: Sprite2D
var _world_canvas: Node2D
var _post_rect: ColorRect
var _post_mat: ShaderMaterial
var _ripple_rect: ColorRect
var _ripple_mat: ShaderMaterial
var _hud_layer: CanvasLayer
var _title_label: Label
var _sub_label: Label
var _solved_label: Label
var _camera: Camera2D
var _spring: RefCounted

func _ready() -> void:
	_load_art_bible()
	_build_scene_graph()

	if has_node("/root/Pilot2DRunner"):
		var runner := get_node("/root/Pilot2DRunner")
		runner.register_scene_router(Callable(self, "_route_scene"))
		runner.register_state_probe(Callable(self, "_state_probe"))

	_apply_scene(_scene_id)

func _load_art_bible() -> void:
	var path := "res://pilot2d/demo-art-bible.json"
	if not FileAccess.file_exists(path):
		return
	var parsed = JSON.parse_string(FileAccess.get_file_as_string(path))
	if typeof(parsed) != TYPE_DICTIONARY:
		return
	_art_bible = parsed
	var tones = _art_bible.get("baseTones", {})
	if typeof(tones) == TYPE_DICTIONARY:
		_tone_dark = Color.html(str(tones.get("dark", "#101218")))
		_tone_mid_dark = Color.html(str(tones.get("midDark", "#242833")))
		_tone_mid_light = Color.html(str(tones.get("midLight", "#B9B2A2")))
		_tone_light = Color.html(str(tones.get("light", "#EBE4D6")))
	var accents = _art_bible.get("accents", [])
	if typeof(accents) == TYPE_ARRAY:
		if accents.size() >= 1 and typeof(accents[0]) == TYPE_DICTIONARY:
			_accent_1 = Color.html(str(accents[0].get("hex", "#B9B2A2")))
		if accents.size() >= 2 and typeof(accents[1]) == TYPE_DICTIONARY:
			_accent_2 = Color.html(str(accents[1].get("hex", "#EBE4D6")))

func _build_scene_graph() -> void:
	# Trauma-enabled Camera2D centered at 1920x1080
	_camera = CameraTrauma2DScript.new()
	_camera.position = Vector2(VIEW_W * 0.5, VIEW_H * 0.5)
	_camera.enabled = true
	add_child(_camera)

	_spring = Spring2DScript.new(Vector2(VIEW_W * 0.5, VIEW_H * 0.48), 180.0, 18.0)

	# World canvas for crisp procedural architecture/props
	_world_canvas = Node2D.new()
	_world_canvas.draw.connect(_draw_world)
	add_child(_world_canvas)

	_canvas_mod = CanvasModulate.new()
	_canvas_mod.color = Color(0.68, 0.67, 0.65, 1.0)
	add_child(_canvas_mod)

	# Normal-mapped procedural medallion using CanvasTexture
	_medallion = Sprite2D.new()
	_medallion.texture = _create_medallion_texture(420)
	_medallion.position = Vector2(VIEW_W * 0.5, VIEW_H * 0.48)
	add_child(_medallion)

	# Real 2D PointLights illuminating the normal-mapped medallion and stage
	_key_light = PointLight2D.new()
	_key_light.texture = _create_radial_light_texture(512)
	_key_light.texture_scale = 2.8
	_key_light.energy = 2.1
	_key_light.height = 140.0
	add_child(_key_light)

	_fill_light = PointLight2D.new()
	_fill_light.texture = _create_radial_light_texture(512)
	_fill_light.texture_scale = 2.2
	_fill_light.energy = 0.85
	_fill_light.height = 110.0
	add_child(_fill_light)

	# Screen-space woodcut engraving + dual selective accent shader layer
	var post_layer := CanvasLayer.new()
	post_layer.layer = 5
	add_child(post_layer)

	_post_rect = ColorRect.new()
	_post_rect.size = Vector2(VIEW_W, VIEW_H)
	_post_rect.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_post_mat = ShaderMaterial.new()
	_post_mat.shader = load("res://shaders/woodcut_accent_post.gdshader") as Shader
	_configure_post_shader_from_bible()
	_post_rect.material = _post_mat
	post_layer.add_child(_post_rect)

	# Zero-screen-texture procedural transition overlay shader layer
	var ripple_layer := CanvasLayer.new()
	ripple_layer.layer = 6
	add_child(ripple_layer)

	_ripple_rect = ColorRect.new()
	_ripple_rect.size = Vector2(VIEW_W, VIEW_H)
	_ripple_rect.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_ripple_mat = ShaderMaterial.new()
	_ripple_mat.shader = load("res://shaders/pilot2d_transition.gdshader") as Shader
	_ripple_mat.set_shader_parameter("transition_mode", 0)
	_ripple_mat.set_shader_parameter("progress", 0.0)
	_ripple_mat.set_shader_parameter("transition_color", _tone_light)
	_ripple_rect.material = _ripple_mat
	ripple_layer.add_child(_ripple_rect)

	# Crisp UI typography layer above post-process shader
	_hud_layer = CanvasLayer.new()
	_hud_layer.layer = 10
	add_child(_hud_layer)

	var hud_bg := ColorRect.new()
	hud_bg.position = Vector2(56, 38)
	hud_bg.size = Vector2(680, 96)
	hud_bg.color = Color(_tone_dark.r, _tone_dark.g, _tone_dark.b, 0.78)
	hud_bg.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_hud_layer.add_child(hud_bg)

	_title_label = Label.new()
	_title_label.position = Vector2(72, 46)
	_title_label.add_theme_font_size_override("font_size", 36)
	_title_label.add_theme_color_override("font_color", _tone_light)
	_hud_layer.add_child(_title_label)

	_sub_label = Label.new()
	_sub_label.position = Vector2(72, 96)
	_sub_label.add_theme_font_size_override("font_size", 20)
	_sub_label.add_theme_color_override("font_color", _tone_mid_light)
	_hud_layer.add_child(_sub_label)

	_solved_label = Label.new()
	_solved_label.position = Vector2(640, 496)
	_solved_label.size = Vector2(640, 60)
	_solved_label.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
	_solved_label.vertical_alignment = VERTICAL_ALIGNMENT_CENTER
	_solved_label.text = "CONNECTIONS VERIFIED"
	_solved_label.add_theme_font_size_override("font_size", 34)
	_solved_label.add_theme_color_override("font_color", _tone_light)
	_solved_label.visible = false
	_hud_layer.add_child(_solved_label)

func _configure_post_shader_from_bible() -> void:
	_post_mat.set_shader_parameter("tone_dark", _tone_dark)
	_post_mat.set_shader_parameter("tone_mid_dark", _tone_mid_dark)
	_post_mat.set_shader_parameter("tone_mid_light", _tone_mid_light)
	_post_mat.set_shader_parameter("tone_light", _tone_light)
	_post_mat.set_shader_parameter("crosshatch_strength", 0.032)
	_post_mat.set_shader_parameter("vignette_strength", 0.28)
	_post_mat.set_shader_parameter("grain_strength", 0.012)
	_post_mat.set_shader_parameter("desaturate_non_accent", 0.90)

	var accents = _art_bible.get("accents", [])
	if typeof(accents) == TYPE_ARRAY and accents.size() >= 1:
		var a1: Dictionary = accents[0]
		var r1: Array = a1.get("hueRangeDeg", [0.0, 0.0])
		_post_mat.set_shader_parameter("accent1_enabled", true)
		_post_mat.set_shader_parameter("accent1_hue_min", float(r1[0]))
		_post_mat.set_shader_parameter("accent1_hue_max", float(r1[1]))
		_post_mat.set_shader_parameter("accent1_min_sat", 0.24)
	if typeof(accents) == TYPE_ARRAY and accents.size() >= 2:
		var a2: Dictionary = accents[1]
		var r2: Array = a2.get("hueRangeDeg", [0.0, 0.0])
		_post_mat.set_shader_parameter("accent2_enabled", true)
		_post_mat.set_shader_parameter("accent2_hue_min", float(r2[0]))
		_post_mat.set_shader_parameter("accent2_hue_max", float(r2[1]))
		_post_mat.set_shader_parameter("accent2_min_sat", 0.22)

func _create_radial_light_texture(size: int) -> GradientTexture2D:
	var grad := Gradient.new()
	grad.colors = PackedColorArray([
		Color(1.0, 1.0, 1.0, 1.0),
		Color(0.85, 0.85, 0.85, 0.45),
		Color(0.0, 0.0, 0.0, 0.0),
	])
	grad.offsets = PackedFloat32Array([0.0, 0.48, 1.0])
	var gtex := GradientTexture2D.new()
	gtex.gradient = grad
	gtex.width = size
	gtex.height = size
	gtex.fill = GradientTexture2D.FILL_RADIAL
	gtex.fill_from = Vector2(0.5, 0.5)
	gtex.fill_to = Vector2(1.0, 0.5)
	return gtex

func _create_medallion_texture(size: int) -> CanvasTexture:
	var diff_img := Image.create(size, size, false, Image.FORMAT_RGBA8)
	var norm_img := Image.create(size, size, false, Image.FORMAT_RGBA8)
	var center := Vector2(size * 0.5, size * 0.5)
	var radius := size * 0.45

	for y in range(size):
		for x in range(size):
			var d := (Vector2(x, y) - center) / radius
			var r2 := d.length_squared()
			if r2 <= 1.0:
				var r := sqrt(r2)
				var nz := sqrt(maxf(0.0, 1.0 - r2))
				var bevel := 0.0
				if r > 0.80 and r < 0.90:
					bevel = 0.28
				elif r > 0.58 and r < 0.63:
					bevel = -0.22
				var n := Vector3(d.x + bevel * d.x, -d.y - bevel * d.y, maxf(0.15, nz)).normalized()
				var col := _tone_mid_light
				if r > 0.86:
					col = _accent_2.darkened(0.18)
				elif r > 0.80:
					col = _tone_light
				elif r > 0.58 and r < 0.63:
					col = _tone_mid_dark
				elif r < 0.14:
					col = _accent_1
				else:
					var angle := atan2(d.y, d.x)
					var tick := fposmod(angle + PI, TAU / 12.0)
					if r > 0.66 and r < 0.78 and tick < 0.06:
						col = _tone_dark
					elif r > 0.22 and r < 0.54:
						col = _tone_light.lerp(_tone_mid_light, r)
				diff_img.set_pixel(x, y, col)
				norm_img.set_pixel(x, y, Color(n.x * 0.5 + 0.5, n.y * 0.5 + 0.5, n.z * 0.5 + 0.5, 1.0))
			else:
				diff_img.set_pixel(x, y, Color(0, 0, 0, 0))
				norm_img.set_pixel(x, y, Color(0.5, 0.5, 1.0, 1.0))

	var ct := CanvasTexture.new()
	ct.diffuse_texture = ImageTexture.create_from_image(diff_img)
	ct.normal_texture = ImageTexture.create_from_image(norm_img)
	return ct

func _route_scene(scene_id: String, seed_val: int, context: Dictionary) -> void:
	_seed = seed_val
	_pre_unlock_all = bool(context.get("pre_unlock_all", false))
	_camera.set_rng_seed(seed_val)
	if scene_id.is_empty():
		_scene_id = "stage_a"
	else:
		_scene_id = scene_id
	_apply_scene(_scene_id)

func _state_probe() -> Dictionary:
	return {
		"customMetrics": {
			"sceneId": _scene_id,
			"seed": _seed,
			"preUnlockAll": _pre_unlock_all,
		}
	}

func _unhandled_input(event: InputEvent) -> void:
	if event is InputEventKey and event.pressed and not event.echo:
		if event.keycode == KEY_TAB:
			if _scene_id == "stage_a":
				_scene_id = "stage_b"
				_trigger_transition()
				_apply_scene(_scene_id)
			elif _scene_id == "stage_b":
				_scene_id = "stage_a"
				_trigger_transition()
				_apply_scene(_scene_id)
		elif event.keycode == KEY_1:
			_scene_id = "stage_a"
			_apply_scene(_scene_id)
		elif event.keycode == KEY_2:
			_scene_id = "stage_b"
			_apply_scene(_scene_id)

func _trigger_transition() -> void:
	_ripple_active = true
	_ripple_progress = 0.0
	_camera.add_trauma(0.18)
	_spring.impulse(Vector2(0.0, -280.0))

func _process(delta: float) -> void:
	_time_elapsed += delta
	var spring_pos: Vector2 = _spring.step(delta)
	if _scene_id == "stage_a" or _scene_id == "stage_b" or _scene_id == "closeup":
		_medallion.position = spring_pos
		_medallion.rotation = sin(_time_elapsed * 0.7) * 0.03 + (0.45 if _scene_id == "stage_b" else 0.0)
	if _ripple_active:
		_ripple_progress += delta * 2.4
		if _ripple_progress >= 1.0:
			_ripple_progress = 0.0
			_ripple_active = false
		_ripple_mat.set_shader_parameter("progress", sin(_ripple_progress * PI) * 0.35 if _ripple_active else 0.0)

func _apply_scene(id: String) -> void:
	_medallion.visible = (id == "stage_a" or id == "stage_b" or id == "closeup" or id == "title")
	_solved_label.visible = (id == "solved")
	_spring.snap(Vector2(VIEW_W * 0.5, VIEW_H * 0.48))
	_medallion.scale = Vector2.ONE
	_key_light.color = _accent_2
	_fill_light.color = _tone_light

	match id:
		"title":
			_canvas_mod.color = Color(0.75, 0.74, 0.72, 1.0)
			_medallion.scale = Vector2(0.92, 0.92)
			_spring.snap(Vector2(VIEW_W * 0.5, VIEW_H * 0.44))
			_key_light.position = Vector2(VIEW_W * 0.36, VIEW_H * 0.30)
			_key_light.energy = 2.0
			_fill_light.position = Vector2(VIEW_W * 0.68, VIEW_H * 0.68)
			_fill_light.energy = 0.9
			_title_label.text = "PILOT2D // DEMO STAGE"
			_sub_label.text = "SEED %d  ·  SCENE: TITLE  ·  PRESS TAB IN STAGE VIEW" % _seed
		"stage_a":
			_canvas_mod.color = Color(0.62, 0.61, 0.60, 1.0)
			_spring.snap(Vector2(VIEW_W * 0.5, VIEW_H * 0.48))
			_key_light.position = Vector2(VIEW_W * 0.32, VIEW_H * 0.30)
			_key_light.energy = 2.3
			_fill_light.position = Vector2(VIEW_W * 0.72, VIEW_H * 0.70)
			_fill_light.energy = 0.75
			_title_label.text = "STAGE A  ·  PRIMARY STATE"
			_sub_label.text = "SEED %d  ·  PRESS TAB TO SWITCH STATE" % _seed
		"stage_b":
			_canvas_mod.color = Color(0.90, 0.88, 0.84, 1.0)
			_spring.snap(Vector2(VIEW_W * 0.5, VIEW_H * 0.48))
			_key_light.position = Vector2(VIEW_W * 0.72, VIEW_H * 0.28)
			_key_light.energy = 2.5
			_key_light.color = _tone_light
			_fill_light.position = Vector2(VIEW_W * 0.26, VIEW_H * 0.72)
			_fill_light.energy = 1.4
			_title_label.text = "STAGE B  ·  ALTERNATE STATE"
			_sub_label.text = "SEED %d  ·  LIVE TAB SWITCH CONFIRMED" % _seed
		"closeup":
			_canvas_mod.color = Color(0.76, 0.75, 0.73, 1.0)
			_medallion.scale = Vector2(1.75, 1.75)
			_spring.snap(Vector2(VIEW_W * 0.5, VIEW_H * 0.52))
			_key_light.position = Vector2(VIEW_W * 0.34, VIEW_H * 0.26)
			_key_light.energy = 2.4
			_fill_light.position = Vector2(VIEW_W * 0.72, VIEW_H * 0.74)
			_fill_light.energy = 0.9
			_title_label.text = "INSPECT  ·  NORMAL-MAPPED CLOSEUP"
			_sub_label.text = "SEED %d  ·  CANVASTEXTURE + POINTLIGHT2D" % _seed
		"board":
			_canvas_mod.color = Color(0.84, 0.82, 0.79, 1.0)
			_key_light.position = Vector2(VIEW_W * 0.5, VIEW_H * 0.20)
			_key_light.energy = 1.3
			_fill_light.position = Vector2(VIEW_W * 0.5, VIEW_H * 0.80)
			_fill_light.energy = 0.8
			_title_label.text = "EVIDENCE BOARD  ·  OPEN"
			_sub_label.text = "SEED %d  ·  NODES UNLINKED" % _seed
		"solved":
			_canvas_mod.color = Color(0.95, 0.93, 0.90, 1.0)
			_key_light.position = Vector2(VIEW_W * 0.5, VIEW_H * 0.45)
			_key_light.energy = 1.9
			_fill_light.position = Vector2(VIEW_W * 0.5, VIEW_H * 0.80)
			_fill_light.energy = 1.0
			_title_label.text = "EVIDENCE BOARD  ·  RESOLVED"
			_sub_label.text = "SEED %d  ·  ALL CONNECTIONS VERIFIED" % _seed
		_:
			_canvas_mod.color = Color(0.68, 0.67, 0.65, 1.0)
			_title_label.text = "SCENE: " + id.to_upper()
			_sub_label.text = "SEED %d" % _seed

	_world_canvas.queue_redraw()

func _draw_world() -> void:
	var bg_col := _tone_dark
	if _scene_id == "stage_b":
		bg_col = _tone_mid_light.darkened(0.18)
	elif _scene_id == "board":
		bg_col = _tone_mid_dark.darkened(0.15)
	elif _scene_id == "solved":
		bg_col = _tone_mid_dark.lightened(0.12)

	_world_canvas.draw_rect(Rect2(0, 0, VIEW_W, VIEW_H), bg_col, true)

	# Outer engraving frame
	_world_canvas.draw_rect(Rect2(44, 32, VIEW_W - 88, VIEW_H - 64), _tone_mid_light, false, 2.0)

	if _scene_id == "title":
		_draw_title_backdrop()
	elif _scene_id == "stage_a" or _scene_id == "stage_b":
		_draw_stage_room(_scene_id == "stage_b")
	elif _scene_id == "closeup":
		_draw_closeup_backdrop()
	elif _scene_id == "board" or _scene_id == "solved":
		_draw_board(_scene_id == "solved")

func _draw_title_backdrop() -> void:
	var step := 120.0
	for i in range(1, 16):
		_world_canvas.draw_line(Vector2(i * step, 32), Vector2(i * step, VIEW_H - 32), _tone_mid_dark, 1.5)
	for j in range(1, 9):
		_world_canvas.draw_line(Vector2(44, j * step), Vector2(VIEW_W - 44, j * step), _tone_mid_dark, 1.5)
	_world_canvas.draw_rect(Rect2(560, 740, 800, 120), _tone_mid_dark, true)
	_world_canvas.draw_rect(Rect2(560, 740, 800, 120), _tone_light, false, 3.0)
	_world_canvas.draw_rect(Rect2(830, 788, 260, 24), _accent_1, true)

func _draw_stage_room(is_alt: bool) -> void:
	var floor_y := VIEW_H * 0.70
	var floor_col := _tone_light.darkened(0.06) if is_alt else _tone_mid_dark.darkened(0.28)
	var pillar_col := _tone_dark if is_alt else _tone_mid_dark
	var arch_col := _tone_mid_dark if is_alt else _tone_mid_light

	# Floor plane
	_world_canvas.draw_rect(Rect2(44, floor_y, VIEW_W - 88, VIEW_H - floor_y - 32), floor_col, true)
	_world_canvas.draw_line(Vector2(44, floor_y), Vector2(VIEW_W - 44, floor_y), _tone_light if not is_alt else _tone_dark, 3.0)

	# Symmetrical architectural pillars
	var pillar_xs := [160.0, 380.0, 1440.0, 1660.0]
	for px in pillar_xs:
		_world_canvas.draw_rect(Rect2(px, 160, 96, floor_y - 160), pillar_col, true)
		_world_canvas.draw_rect(Rect2(px, 160, 96, floor_y - 160), arch_col, false, 2.0)

	# Central arch framing the focal_beacon ROI ([0.39, 0.20, 0.22, 0.56])
	var roi_rect := Rect2(VIEW_W * 0.39, VIEW_H * 0.20, VIEW_W * 0.22, VIEW_H * 0.56)
	var panel_col := _tone_dark if is_alt else _tone_mid_light.darkened(0.10)
	_world_canvas.draw_rect(roi_rect, panel_col, true)
	_world_canvas.draw_rect(roi_rect, _tone_light if is_alt else _tone_dark, false, 4.0)
	# Inner high-contrast plinth inside focal_beacon
	_world_canvas.draw_rect(Rect2(VIEW_W * 0.43, VIEW_H * 0.67, VIEW_W * 0.14, 52), _tone_light if not is_alt else _tone_mid_light, true)

	# High-contrast floor marker inside floor_marker ROI ([0.14, 0.72, 0.36, 0.16])
	var mark_rect := Rect2(VIEW_W * 0.17, VIEW_H * 0.75, VIEW_W * 0.30, VIEW_H * 0.10)
	_world_canvas.draw_rect(mark_rect, _tone_light if not is_alt else _tone_dark, true)
	_world_canvas.draw_rect(mark_rect.grow(-16.0), _accent_1 if not is_alt else _accent_2, true)
	# Alternate-state right-side beacon stripes for unmistakable Tab diff
	if is_alt:
		for k in range(5):
			_world_canvas.draw_rect(Rect2(1260.0 + k * 90.0, 220.0, 48.0, 460.0), _tone_dark, true)
	else:
		_world_canvas.draw_rect(Rect2(1280.0, 320.0, 260.0, 18.0), _accent_2, true)

	# Directional diagonal floor stripes
	for s in range(7):
		var sx := 200.0 + s * 240.0
		_world_canvas.draw_line(Vector2(sx, floor_y), Vector2(sx + (180.0 if is_alt else -120.0), VIEW_H - 36), arch_col, 2.0)

func _draw_closeup_backdrop() -> void:
	for i in range(18):
		var radius := 240.0 + i * 48.0
		_world_canvas.draw_arc(Vector2(VIEW_W * 0.5, VIEW_H * 0.52), radius, 0, TAU, 96, _tone_mid_dark, 2.0)
	_world_canvas.draw_rect(Rect2(120, 220, 220, 44), _accent_1, true)
	_world_canvas.draw_rect(Rect2(1580, 760, 220, 44), _accent_2, true)

func _draw_board(is_solved: bool) -> void:
	# Grid background
	for gx in range(120, int(VIEW_W) - 80, 80):
		_world_canvas.draw_line(Vector2(gx, 140), Vector2(gx, VIEW_H - 80), _tone_mid_light.darkened(0.45), 1.0)
	for gy in range(140, int(VIEW_H) - 60, 80):
		_world_canvas.draw_line(Vector2(100, gy), Vector2(VIEW_W - 100, gy), _tone_mid_light.darkened(0.45), 1.0)

	var nodes := [
		Vector2(360, 360),
		Vector2(960, 290),
		Vector2(1540, 380),
		Vector2(560, 740),
		Vector2(1320, 740),
	]

	if is_solved:
		# Thick verified linking threads + resolved central banner
		var pairs := [[0, 1], [1, 2], [0, 3], [3, 4], [4, 2], [1, 3], [1, 4]]
		for p in pairs:
			_world_canvas.draw_line(nodes[p[0]], nodes[p[1]], _accent_1, 8.0)
		_world_canvas.draw_rect(Rect2(640, 460, 640, 130), _tone_light, true)
		_world_canvas.draw_rect(Rect2(640, 460, 640, 130), _accent_1, false, 6.0)
		_world_canvas.draw_rect(Rect2(700, 502, 520, 46), _tone_dark, true)

	for i in range(nodes.size()):
		var pt: Vector2 = nodes[i]
		var card := Rect2(pt - Vector2(115, 72), Vector2(230, 144))
		_world_canvas.draw_rect(card, _tone_light if is_solved else _tone_mid_light, true)
		_world_canvas.draw_rect(card, _accent_2 if is_solved else _tone_dark, false, 4.0)
		_world_canvas.draw_circle(pt + Vector2(0, -56), 12.0, _accent_1 if is_solved else _tone_dark)
		_world_canvas.draw_rect(Rect2(pt + Vector2(-84, -18), Vector2(168, 16)), _tone_dark, true)
		_world_canvas.draw_rect(Rect2(pt + Vector2(-84, 14), Vector2(124, 12)), _tone_mid_dark, true)
