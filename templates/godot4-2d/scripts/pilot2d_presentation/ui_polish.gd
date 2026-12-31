class_name Pilot2DUIPolish
extends RefCounted

## Art-directed UI theme factory, web-safe spring button enhancer, and punctuation-aware
## typewriter dialogue panel. Enforces Control.FOCUS_NONE on spring buttons,
## MOUSE_FILTER_IGNORE on decorative containers, and explicit high-contrast 4-state colors.

const PALETTES := {
	&"noir_parchment": {
		"panel_bg": Color(0.09, 0.08, 0.07, 0.94),
		"panel_border": Color(0.76, 0.62, 0.36, 0.88),
		"shadow": Color(0.0, 0.0, 0.0, 0.52),
		"badge_bg": Color(0.84, 0.66, 0.34, 1.0),
		"badge_text": Color(0.10, 0.08, 0.05, 1.0),
		"text_main": Color(0.95, 0.92, 0.84, 1.0),
		"text_muted": Color(0.68, 0.64, 0.56, 1.0),
		"btn_normal_bg": Color(0.14, 0.12, 0.10, 0.96),
		"btn_normal_border": Color(0.68, 0.54, 0.30, 0.85),
		"btn_normal_text": Color(0.96, 0.92, 0.82, 1.0),
		"btn_hover_bg": Color(0.24, 0.19, 0.13, 0.98),
		"btn_hover_border": Color(0.95, 0.78, 0.44, 1.0),
		"btn_hover_text": Color(1.0, 0.97, 0.88, 1.0),
		"btn_pressed_bg": Color(0.78, 0.60, 0.28, 1.0),
		"btn_pressed_border": Color(1.0, 0.88, 0.58, 1.0),
		"btn_pressed_text": Color(0.10, 0.08, 0.04, 1.0),
		"btn_disabled_bg": Color(0.10, 0.10, 0.10, 0.82),
		"btn_disabled_border": Color(0.32, 0.30, 0.27, 0.65),
		"btn_disabled_text": Color(0.56, 0.53, 0.48, 0.90),
		"accent": Color(0.92, 0.72, 0.36, 1.0),
	},
	&"ink_slate": {
		"panel_bg": Color(0.08, 0.10, 0.14, 0.94),
		"panel_border": Color(0.58, 0.68, 0.82, 0.84),
		"shadow": Color(0.01, 0.02, 0.04, 0.56),
		"badge_bg": Color(0.22, 0.32, 0.46, 1.0),
		"badge_text": Color(0.94, 0.96, 0.99, 1.0),
		"text_main": Color(0.92, 0.94, 0.98, 1.0),
		"text_muted": Color(0.60, 0.67, 0.78, 1.0),
		"btn_normal_bg": Color(0.12, 0.15, 0.21, 0.96),
		"btn_normal_border": Color(0.46, 0.56, 0.72, 0.85),
		"btn_normal_text": Color(0.92, 0.95, 0.99, 1.0),
		"btn_hover_bg": Color(0.19, 0.25, 0.35, 0.98),
		"btn_hover_border": Color(0.74, 0.84, 0.98, 1.0),
		"btn_hover_text": Color(1.0, 1.0, 1.0, 1.0),
		"btn_pressed_bg": Color(0.46, 0.62, 0.86, 1.0),
		"btn_pressed_border": Color(0.84, 0.92, 1.0, 1.0),
		"btn_pressed_text": Color(0.06, 0.08, 0.12, 1.0),
		"btn_disabled_bg": Color(0.09, 0.10, 0.12, 0.82),
		"btn_disabled_border": Color(0.26, 0.30, 0.36, 0.65),
		"btn_disabled_text": Color(0.52, 0.57, 0.66, 0.90),
		"accent": Color(0.64, 0.78, 0.98, 1.0),
	},
}


static func _make_box(
	bg: Color,
	border: Color,
	shadow: Color,
	border_w: int = 1,
	radius: int = 4,
	pad_h: float = 18.0,
	pad_v: float = 10.0,
	shadow_sz: int = 6
) -> StyleBoxFlat:
	var sb := StyleBoxFlat.new()
	sb.bg_color = bg
	sb.border_color = border
	sb.set_border_width_all(border_w)
	sb.set_corner_radius_all(radius)
	sb.content_margin_left = pad_h
	sb.content_margin_right = pad_h
	sb.content_margin_top = pad_v
	sb.content_margin_bottom = pad_v
	sb.shadow_color = shadow
	sb.shadow_size = shadow_sz
	sb.shadow_offset = Vector2(0.0, 3.0)
	return sb


## Builds an editorial Theme for UI panels, labels, and buttons.
## Note: a Theme alone cannot disable keyboard focus (Space-key accidental press on buttons).
## Prefer `apply_editorial_theme(root)` or call `attach_spring_button()` on every BaseButton.
static func create_editorial_theme(palette: StringName = &"noir_parchment") -> Theme:
	var p: Dictionary = PALETTES.get(palette, PALETTES[&"noir_parchment"])
	var theme := Theme.new()

	var panel_sb := _make_box(p["panel_bg"], p["panel_border"], p["shadow"], 1, 6, 22.0, 16.0, 10)
	theme.set_stylebox("panel", "PanelContainer", panel_sb)
	theme.set_stylebox("panel", "Panel", panel_sb)

	theme.set_stylebox("normal", "Button", _make_box(p["btn_normal_bg"], p["btn_normal_border"], p["shadow"], 1, 4, 20.0, 10.0, 4))
	theme.set_stylebox("hover", "Button", _make_box(p["btn_hover_bg"], p["btn_hover_border"], p["shadow"], 2, 4, 20.0, 10.0, 8))
	theme.set_stylebox("pressed", "Button", _make_box(p["btn_pressed_bg"], p["btn_pressed_border"], p["shadow"], 2, 4, 20.0, 10.0, 2))
	theme.set_stylebox("disabled", "Button", _make_box(p["btn_disabled_bg"], p["btn_disabled_border"], Color(0, 0, 0, 0), 1, 4, 20.0, 10.0, 0))
	theme.set_stylebox("focus", "Button", StyleBoxEmpty.new())

	# Explicit high-contrast 4-state colors (zero washed-out hover or invisible disabled)
	theme.set_color("font_color", "Button", p["btn_normal_text"])
	theme.set_color("font_hover_color", "Button", p["btn_hover_text"])
	theme.set_color("font_pressed_color", "Button", p["btn_pressed_text"])
	theme.set_color("font_disabled_color", "Button", p["btn_disabled_text"])
	theme.set_color("font_focus_color", "Button", p["btn_hover_text"])

	theme.set_color("font_color", "Label", p["text_main"])
	theme.set_color("default_color", "RichTextLabel", p["text_main"])

	theme.set_font_size("font_size", "Label", 18)
	theme.set_font_size("font_size", "Button", 17)
	return theme


static func _disable_button_focus_recursive(node: Node) -> void:
	if node == null:
		return
	if node is BaseButton:
		(node as BaseButton).focus_mode = Control.FOCUS_NONE
	for child in node.get_children():
		_disable_button_focus_recursive(child)


## Applies `create_editorial_theme()` to `root` (when `root` is a Control) and
## recursively sets `focus_mode = Control.FOCUS_NONE` on all BaseButton nodes
## (including `root` itself) when `disable_button_focus` is true.
static func apply_editorial_theme(root: Node, disable_button_focus: bool = true) -> Theme:
	var theme := create_editorial_theme()
	if root != null:
		if root is Control:
			(root as Control).theme = theme
		if disable_button_focus:
			_disable_button_focus_recursive(root)
	return theme


static func mark_decorative(control: Control, recursive: bool = true) -> void:
	if control == null:
		return
	if not (control is BaseButton) and not (control is LineEdit) and not (control is TextEdit) and not (control is Slider):
		control.mouse_filter = Control.MOUSE_FILTER_IGNORE
	if recursive:
		for child in control.get_children():
			if child is Control:
				mark_decorative(child as Control, true)


static func attach_spring_button(
	btn: BaseButton,
	foley_player: Node = null,
	hover_streams: Array = [],
	click_streams: Array = []
) -> void:
	if btn == null:
		return
	# Idempotency guard: never attach duplicate spring/foley lambda handlers
	if btn.has_meta(&"pilot2d_spring_bound"):
		return
	btn.set_meta(&"pilot2d_spring_bound", true)
	# Mandatory web trap-proofing: prevent accidental Space triggering focused buttons.
	btn.focus_mode = Control.FOCUS_NONE
	btn.pivot_offset = btn.size * 0.5
	btn.resized.connect(func() -> void:
		if is_instance_valid(btn):
			btn.pivot_offset = btn.size * 0.5
	)

	var anim_scale := func(target: Vector2, dur: float, trans: int) -> void:
		if not is_instance_valid(btn) or not btn.is_inside_tree():
			return
		btn.pivot_offset = btn.size * 0.5
		var tw := btn.create_tween()
		tw.tween_property(btn, "scale", target, dur).set_trans(trans).set_ease(Tween.EASE_OUT)

	btn.mouse_entered.connect(func() -> void:
		if btn.disabled:
			return
		anim_scale.call(Vector2(1.045, 1.045), 0.12, Tween.TRANS_BACK)
		if foley_player != null and foley_player.has_method("play_varied") and hover_streams.size() > 0:
			foley_player.call("play_varied", hover_streams, 0.05, 1.0, 0.06)
	)
	btn.mouse_exited.connect(func() -> void:
		anim_scale.call(Vector2.ONE, 0.14, Tween.TRANS_QUAD)
	)
	btn.button_down.connect(func() -> void:
		if btn.disabled:
			return
		anim_scale.call(Vector2(0.955, 0.935), 0.06, Tween.TRANS_QUAD)
	)
	btn.button_up.connect(func() -> void:
		if btn.disabled:
			return
		var target := Vector2(1.045, 1.045) if btn.is_hovered() else Vector2.ONE
		anim_scale.call(target, 0.16, Tween.TRANS_ELASTIC)
		if foley_player != null and foley_player.has_method("play_varied") and click_streams.size() > 0:
			foley_player.call("play_varied", click_streams, 0.06, 1.2, 0.04)
	)


## Expressive editorial dialogue panel with speaker nameplate, punctuation-aware reveal beats,
## skip-to-end, and pulsing continue caret.
class TypewriterBox extends PanelContainer:
	class _CaretTriangle extends Control:
		var color: Color = Color(0.92, 0.72, 0.36, 1.0)
		func _init(c: Color) -> void:
			color = c
			custom_minimum_size = Vector2(14.0, 9.0)
			size = Vector2(14.0, 9.0)
			mouse_filter = Control.MOUSE_FILTER_IGNORE
		func _draw() -> void:
			var pts := PackedVector2Array([
				Vector2(1.0, 1.0),
				Vector2(size.x - 1.0, 1.0),
				Vector2(size.x * 0.5, size.y - 1.0),
			])
			draw_colored_polygon(pts, color)

	var palette_name: StringName = &"noir_parchment"
	var _speaker_badge: PanelContainer = null
	var _speaker_label: Label = null
	var _body_label: Label = null
	var _caret_icon: _CaretTriangle = null

	var _full_text: String = ""
	var _visible_count: int = 0
	var _chars_per_sec: float = 34.0
	var _accum_sec: float = 0.0
	var _pause_remaining: float = 0.0
	var _caret_time: float = 0.0
	var _finished: bool = true
	var show_caret: bool = true

	func _init(palette: StringName = &"noir_parchment") -> void:
		palette_name = palette
		_build_ui()

	func _build_ui() -> void:
		var p: Dictionary = PALETTES.get(palette_name, PALETTES[&"noir_parchment"])
		var panel_sb := StyleBoxFlat.new()
		panel_sb.bg_color = p["panel_bg"]
		panel_sb.border_color = p["panel_border"]
		panel_sb.set_border_width_all(1)
		panel_sb.set_corner_radius_all(6)
		panel_sb.content_margin_left = 22.0
		panel_sb.content_margin_right = 22.0
		panel_sb.content_margin_top = 16.0
		panel_sb.content_margin_bottom = 14.0
		panel_sb.shadow_color = p["shadow"]
		panel_sb.shadow_size = 10
		panel_sb.shadow_offset = Vector2(0.0, 4.0)
		add_theme_stylebox_override("panel", panel_sb)
		mouse_filter = Control.MOUSE_FILTER_IGNORE

		var root_col := VBoxContainer.new()
		root_col.add_theme_constant_override("separation", 10)
		root_col.mouse_filter = Control.MOUSE_FILTER_IGNORE
		add_child(root_col)

		var header_row := HBoxContainer.new()
		header_row.mouse_filter = Control.MOUSE_FILTER_IGNORE
		root_col.add_child(header_row)

		_speaker_badge = PanelContainer.new()
		_speaker_badge.mouse_filter = Control.MOUSE_FILTER_IGNORE
		var badge_sb := StyleBoxFlat.new()
		badge_sb.bg_color = p["badge_bg"]
		badge_sb.border_color = p["badge_bg"]
		badge_sb.set_corner_radius_all(3)
		badge_sb.content_margin_left = 14.0
		badge_sb.content_margin_right = 14.0
		badge_sb.content_margin_top = 4.0
		badge_sb.content_margin_bottom = 4.0
		badge_sb.shadow_color = Color(0.0, 0.0, 0.0, 0.25)
		badge_sb.shadow_size = 3
		badge_sb.shadow_offset = Vector2(0.0, 2.0)
		_speaker_badge.add_theme_stylebox_override("panel", badge_sb)
		header_row.add_child(_speaker_badge)

		_speaker_label = Label.new()
		_speaker_label.add_theme_color_override("font_color", p["badge_text"])
		_speaker_label.add_theme_font_size_override("font_size", 14)
		_speaker_label.mouse_filter = Control.MOUSE_FILTER_IGNORE
		_speaker_badge.add_child(_speaker_label)

		var rule := ColorRect.new()
		rule.color = Color(p["panel_border"].r, p["panel_border"].g, p["panel_border"].b, 0.42)
		rule.custom_minimum_size = Vector2(0.0, 1.0)
		rule.mouse_filter = Control.MOUSE_FILTER_IGNORE
		root_col.add_child(rule)

		_body_label = Label.new()
		_body_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
		_body_label.add_theme_color_override("font_color", p["text_main"])
		_body_label.add_theme_font_size_override("font_size", 19)
		_body_label.custom_minimum_size = Vector2(420.0, 56.0)
		_body_label.mouse_filter = Control.MOUSE_FILTER_IGNORE
		root_col.add_child(_body_label)

		var footer := HBoxContainer.new()
		footer.alignment = BoxContainer.ALIGNMENT_END
		footer.mouse_filter = Control.MOUSE_FILTER_IGNORE
		root_col.add_child(footer)

		_caret_icon = _CaretTriangle.new(p["accent"])
		_caret_icon.modulate.a = 0.0
		footer.add_child(_caret_icon)

	func set_caret_visible(enabled: bool) -> void:
		show_caret = enabled
		if _caret_icon != null:
			_caret_icon.visible = enabled
			if not enabled:
				_caret_icon.modulate.a = 0.0
			elif _finished:
				_caret_icon.modulate.a = 1.0

	func set_dialogue(speaker: String, text: String, cps: float = 34.0) -> void:
		_speaker_label.text = speaker.to_upper()
		_speaker_badge.visible = speaker.length() > 0
		_full_text = text
		_visible_count = 0
		_chars_per_sec = maxf(4.0, cps)
		_accum_sec = 0.0
		_pause_remaining = 0.0
		_finished = text.length() == 0
		_body_label.text = ""
		_caret_icon.visible = show_caret
		_caret_icon.modulate.a = 1.0 if (_finished and show_caret) else 0.0

	func skip_to_end() -> void:
		_visible_count = _full_text.length()
		_body_label.text = _full_text
		_pause_remaining = 0.0
		_finished = true
		_caret_icon.visible = show_caret
		_caret_icon.modulate.a = 1.0 if show_caret else 0.0

	func is_finished() -> bool:
		return _finished

	func get_visible_text() -> String:
		return _body_label.text

	static func _punctuation_beat(ch: String) -> float:
		match ch:
			",", "，", ";", "；", ":", "：":
				return 0.14
			".", "。", "!", "！", "?", "？":
				return 0.28
			"…":
				return 0.34
			_:
				return 0.0

	func step(dt: float) -> void:
		if not is_finite(dt) or dt <= 0.0:
			return
		var safe_dt := clampf(dt, 0.0, 0.1)
		_caret_time += safe_dt

		if _finished:
			_caret_icon.visible = show_caret
			_caret_icon.modulate.a = (0.45 + 0.55 * (0.5 + 0.5 * sin(_caret_time * 5.2))) if show_caret else 0.0
			return

		if _pause_remaining > 0.0:
			_pause_remaining = maxf(0.0, _pause_remaining - safe_dt)
			return

		_accum_sec += safe_dt
		var char_interval := 1.0 / _chars_per_sec
		while _accum_sec >= char_interval and _visible_count < _full_text.length():
			_accum_sec -= char_interval
			var ch := _full_text.substr(_visible_count, 1)
			_visible_count += 1
			_body_label.text = _full_text.substr(0, _visible_count)
			var pause := _punctuation_beat(ch)
			if pause > 0.0:
				_pause_remaining = pause
				break

		if _visible_count >= _full_text.length():
			_finished = true
			_caret_icon.visible = show_caret
			_caret_icon.modulate.a = 1.0 if show_caret else 0.0

	func _process(delta: float) -> void:
		step(delta)


static func create_typewriter_box(palette: StringName = &"noir_parchment") -> TypewriterBox:
	return TypewriterBox.new(palette)
