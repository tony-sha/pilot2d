extends Node

## pilot2d engine-agnostic deterministic replay, capture, and telemetry runtime.
## Registered as Autoload `Pilot2DRunner`.

var _scene_router: Callable = Callable()
var _state_probe: Callable = Callable()
var _action_probe: Callable = Callable()
var _pre_quit_hooks: Array[Callable] = []
var _filmstrip_results: Array = []
var _rng: RandomNumberGenerator = RandomNumberGenerator.new()

var _seed: int = 0
var _active_scene_id: String = ""
var _current_checkpoint_id: String = ""
var _session_path: String = ""
var _out_dir: String = ""
var _verify_mode: bool = false
var _pre_unlock_all: bool = false
var _cli_launch_args: Array = []

var _session_data: Dictionary = {}
var _recorded_errors: Array[String] = []
var _checkpoint_errors: int = 0
var _last_frame_usec: int = 0
var _session_frame_ms: Array[float] = []
var _checkpoint_frame_ms: Array[float] = []
var _sampling_enabled: bool = false
var _warmup_completed: bool = false
var _warmup_frames: int = 12
var _startup_ms: float = 0.0
var _startup_recorded: bool = false
var _frame_counter: int = 0
var _last_mouse_pos: Vector2 = Vector2.ZERO
var _max_draw_calls: int = 0
var _checkpoint_max_draw_calls: int = 0
var _debug_overlay_enabled: bool = false
var _debug_collisions_enabled: bool = false
var _aim_vec: Vector2 = Vector2.ZERO
var _active_held_keys: Dictionary = {}
var _active_held_actions: Dictionary = {}
var _debug_overlay_layer: CanvasLayer = null
var _debug_overlay_label: Label = null

func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	_parse_cli_args()
	_rng.seed = _seed
	if _verify_mode and not _session_path.is_empty():
		_apply_early_session_hints()
		call_deferred("_begin_verify_loop")

func _apply_early_session_hints() -> void:
	if not FileAccess.file_exists(_session_path):
		return
	var raw_text := FileAccess.get_file_as_string(_session_path)
	var parsed = JSON.parse_string(raw_text)
	if typeof(parsed) != TYPE_DICTIONARY:
		return
	_session_data = parsed
	if bool(_session_data.get("debugCollisions", false)):
		_debug_collisions_enabled = true
		get_tree().debug_collisions_hint = true

func _parse_cli_args() -> void:
	var user_args := OS.get_cmdline_user_args()
	_cli_launch_args = []
	for raw_arg in user_args:
		var arg := str(raw_arg)
		_cli_launch_args.append(arg)
		if arg.begins_with("--scene="):
			_active_scene_id = arg.substr(8)
		elif arg.begins_with("--seed="):
			_seed = arg.substr(7).to_int()
		elif arg.begins_with("--pilot2d-session="):
			_session_path = arg.substr(18)
			_verify_mode = true
		elif arg.begins_with("--pilot2d-out="):
			_out_dir = arg.substr(14)
		elif arg == "--pre-unlock-all" or arg == "--pre_unlock_all" or arg == "--unlock-all":
			_pre_unlock_all = true

func _process(_delta: float) -> void:
	_frame_counter += 1
	var now_usec := Time.get_ticks_usec()
	if _sampling_enabled and _last_frame_usec > 0:
		var dt_ms := float(now_usec - _last_frame_usec) / 1000.0
		if dt_ms > 0.001 and dt_ms < 5000.0:
			_session_frame_ms.append(dt_ms)
			_checkpoint_frame_ms.append(dt_ms)
		var dc := int(Performance.get_monitor(Performance.RENDER_TOTAL_DRAW_CALLS_IN_FRAME))
		if dc > _max_draw_calls:
			_max_draw_calls = dc
		if dc > _checkpoint_max_draw_calls:
			_checkpoint_max_draw_calls = dc
	_last_frame_usec = now_usec
	if _debug_overlay_enabled and _debug_overlay_label != null:
		var live_fps := _compute_avg_fps(_session_frame_ms)
		_debug_overlay_label.text = "PILOT2D DEBUG | cp=%s | seed=%d | fps=%.1f | aim=(%.2f,%.2f) | keys=%s | acts=%s" % [
			_current_checkpoint_id,
			_seed,
			live_fps,
			_aim_vec.x,
			_aim_vec.y,
			",".join(PackedStringArray(_active_held_keys.keys())),
			",".join(PackedStringArray(_active_held_actions.keys())),
		]

## Register a callable invoked as router.call(scene_id, seed, context).
## context = { is_verify: bool, pre_unlock_all: bool, checkpoint_id: String, launch_args: Array }
func register_scene_router(router: Callable) -> void:
	_scene_router = router

## Register an optional callable returning { customMetrics: Dictionary, rois: Array }.
func register_state_probe(probe: Callable) -> void:
	_state_probe = probe

## Register an optional callable returning action combat telemetry for filmstrip sampling:
## { state: String, clip: String, phase: String, frame: int, hitboxRects: Array, centroid: Array }.
func register_action_probe(probe: Callable) -> void:
	_action_probe = probe

## Register a callback invoked during graceful quit before audio drain.
## Invalid or duplicate callables are ignored.
func register_pre_quit_hook(hook: Callable) -> void:
	if not hook.is_valid():
		return
	for existing in _pre_quit_hooks:
		if existing == hook:
			return
	_pre_quit_hooks.append(hook)

## Remove all registered pre-quit callbacks.
func clear_pre_quit_hooks() -> void:
	_pre_quit_hooks.clear()

func get_rng() -> RandomNumberGenerator:
	return _rng

func get_seed() -> int:
	return _seed

func is_verify_mode() -> bool:
	return _verify_mode

func get_active_scene_id() -> String:
	return _active_scene_id

func get_current_checkpoint_id() -> String:
	return _current_checkpoint_id

func is_debug_overlay_enabled() -> bool:
	return _debug_overlay_enabled

func get_aim_vec() -> Vector2:
	return _aim_vec

func report_error(msg: String) -> void:
	var text := msg.strip_edges()
	if text.is_empty():
		return
	_recorded_errors.append(text)
	_checkpoint_errors += 1
	printerr("PILOT2D_RUNTIME_ERROR: ", text)

func _begin_verify_loop() -> void:
	# Allow main scene _ready() to complete and register router/probe.
	await get_tree().process_frame

	if not FileAccess.file_exists(_session_path):
		report_error("Session manifest not found: " + _session_path)
		await _write_and_quit(2)
		return

	var raw_text := FileAccess.get_file_as_string(_session_path)
	var parsed = JSON.parse_string(raw_text)
	if typeof(parsed) != TYPE_DICTIONARY:
		report_error("Invalid session manifest JSON")
		await _write_and_quit(2)
		return
	_session_data = parsed
	_warmup_frames = clampi(int(_session_data.get("warmupFrames", 12)), 0, 600)
	if _session_data.has("fixedPhysicsFps"):
		Engine.physics_ticks_per_second = clampi(int(_session_data["fixedPhysicsFps"]), 15, 240)
	_debug_overlay_enabled = bool(_session_data.get("debugOverlay", false))
	_debug_collisions_enabled = bool(_session_data.get("debugCollisions", false))
	if _debug_collisions_enabled:
		get_tree().debug_collisions_hint = true
	if _debug_overlay_enabled:
		_ensure_debug_overlay()

	if _session_data.has("seed"):
		_seed = int(_session_data["seed"])
		_rng.seed = _seed
	if _session_data.has("outDir") and _out_dir.is_empty():
		_out_dir = str(_session_data["outDir"])

	var checkpoints: Array = _session_data.get("checkpoints", [])
	if checkpoints.is_empty():
		report_error("Session manifest contains no checkpoints")
		await _write_and_quit(2)
		return

	var cp_results: Array = []
	for i in range(checkpoints.size()):
		var cp: Dictionary = checkpoints[i]
		var cp_id := str(cp.get("id", "cp_%d" % i))
		_current_checkpoint_id = cp_id
		_checkpoint_errors = 0
		_checkpoint_frame_ms.clear()
		_checkpoint_max_draw_calls = 0

		var cp_launch_args: Array = cp.get("launchArgs", _cli_launch_args)
		var cp_pre_unlock := _pre_unlock_all
		var cp_scene := _active_scene_id
		var cp_seed := _seed
		for raw_la in cp_launch_args:
			var la := str(raw_la)
			if la.begins_with("--scene="):
				cp_scene = la.substr(8)
			elif la.begins_with("--seed="):
				cp_seed = la.substr(7).to_int()
			elif la == "--pre-unlock-all" or la == "--pre_unlock_all" or la == "--unlock-all":
				cp_pre_unlock = true

		var is_continuation := cp.has("continueFrom") and not str(cp.get("continueFrom", "")).is_empty()
		if not is_continuation:
			_seed = cp_seed
			_rng.seed = _seed
			_active_scene_id = cp_scene
			if _scene_router.is_valid():
				var ctx := {
					"is_verify": true,
					"pre_unlock_all": cp_pre_unlock,
					"checkpoint_id": cp_id,
					"launch_args": cp_launch_args,
				}
				_scene_router.call(cp_scene, _seed, ctx)

		# Record startup time when first frame after initial route settles
		if not _startup_recorded:
			await get_tree().process_frame
			_startup_ms = float(Time.get_ticks_msec())
			_startup_recorded = true

		# Exclude cold swapchain warmup frames once per session before sampling
		if not _warmup_completed:
			if _warmup_frames > 0:
				await _await_frames(_warmup_frames)
			_warmup_completed = true

		# Execute waitFrames and replay actions while sampling real frame timings
		_last_frame_usec = Time.get_ticks_usec()
		_sampling_enabled = true

		var initial_wait := int(cp.get("waitFrames", 0))
		if initial_wait > 0:
			await _await_frames(initial_wait)

		var actions: Array = cp.get("actions", [])
		for raw_act in actions:
			if typeof(raw_act) == TYPE_DICTIONARY:
				await _execute_action(raw_act)

		var input_tape: Array = cp.get("inputTape", [])
		var active_filmstrips: Array = []
		var top_fs = _session_data.get("filmstrips", [])
		if typeof(top_fs) == TYPE_ARRAY:
			for f_spec in top_fs:
				if typeof(f_spec) == TYPE_DICTIONARY:
					active_filmstrips.append(f_spec)
		var cp_fs = cp.get("filmstrips", [])
		if typeof(cp_fs) == TYPE_ARRAY:
			for f_spec in cp_fs:
				if typeof(f_spec) == TYPE_DICTIONARY:
					active_filmstrips.append(f_spec)
		if not input_tape.is_empty() or not active_filmstrips.is_empty():
			await _execute_input_tape(input_tape, active_filmstrips, cp_id)

		# Ensure at least 2 frames sampled per checkpoint
		if _checkpoint_frame_ms.is_empty():
			await _await_frames(2)

		_release_all_inputs()
		_sampling_enabled = false

		# Wait for GPU frame completion and capture exact viewport image
		await RenderingServer.frame_post_draw
		var frame_file := str(cp.get("capture", ""))
		var capture_ok := _capture_frame(frame_file)
		if not capture_ok:
			report_error("Failed to capture frame: " + frame_file)

		# Collect optional state probe metrics/ROIs
		var probe_metrics: Dictionary = {}
		var probe_rois: Array = []
		if _state_probe.is_valid():
			var probe_out = _state_probe.call()
			if typeof(probe_out) == TYPE_DICTIONARY:
				if typeof(probe_out.get("customMetrics")) == TYPE_DICTIONARY:
					probe_metrics = probe_out["customMetrics"]
				if typeof(probe_out.get("rois")) == TYPE_ARRAY:
					probe_rois = probe_out["rois"]

		var cp_avg_fps := _compute_avg_fps(_checkpoint_frame_ms)
		var cp_entry: Dictionary = {
			"id": cp_id,
			"frameFile": frame_file,
			"frameIndex": _frame_counter,
			"avgFps": snappedf(cp_avg_fps, 0.01),
			"drawCalls": _checkpoint_max_draw_calls,
			"errors": _checkpoint_errors,
		}
		if not probe_rois.is_empty():
			cp_entry["rois"] = probe_rois
		if not probe_metrics.is_empty():
			cp_entry["customMetrics"] = probe_metrics
		cp_results.append(cp_entry)

	_write_session_telemetry(cp_results)
	await _graceful_quit(0)

func _write_and_quit(exit_code: int) -> void:
	_write_session_telemetry([])
	await _graceful_quit(exit_code)

func _stop_all_audio_players(node: Node) -> void:
	if node == null:
		return
	if node is AudioStreamPlayer or node is AudioStreamPlayer2D or node is AudioStreamPlayer3D:
		node.stop()
		node.stream_paused = false
		node.autoplay = false
		node.stream = null
	for child in node.get_children():
		_stop_all_audio_players(child)

func _graceful_quit(exit_code: int) -> void:
	_sampling_enabled = false
	_release_all_inputs()
	var hooks := _pre_quit_hooks.duplicate()
	for hook in hooks:
		if hook.is_valid():
			hook.call()
	_stop_all_audio_players(get_tree().root)
	await _await_frames(3)
	get_tree().quit(exit_code)

func _await_frames(count: int) -> void:
	for _i in range(maxi(0, count)):
		await get_tree().process_frame

func _resolve_point(x: float, y: float) -> Vector2:
	var vp_size := get_viewport().get_visible_rect().size
	if x >= 0.0 and x <= 1.0 and y >= 0.0 and y <= 1.0:
		return Vector2(x * vp_size.x, y * vp_size.y)
	return Vector2(x, y)

func _mouse_button_from_name(name_str: String) -> MouseButton:
	match name_str.to_lower():
		"right":
			return MOUSE_BUTTON_RIGHT
		"middle":
			return MOUSE_BUTTON_MIDDLE
		_:
			return MOUSE_BUTTON_LEFT

func _keycode_from_name(name_str: String) -> Key:
	match name_str.to_lower():
		"tab":
			return KEY_TAB
		"enter", "return":
			return KEY_ENTER
		"space":
			return KEY_SPACE
		"escape", "esc":
			return KEY_ESCAPE
		"up":
			return KEY_UP
		"down":
			return KEY_DOWN
		"left":
			return KEY_LEFT
		"right":
			return KEY_RIGHT
		"backspace":
			return KEY_BACKSPACE
		"delete", "del":
			return KEY_DELETE
		"home":
			return KEY_HOME
		"end":
			return KEY_END
		"pageup":
			return KEY_PAGEUP
		"pagedown":
			return KEY_PAGEDOWN
		"shift":
			return KEY_SHIFT
		"control", "ctrl":
			return KEY_CTRL
		"alt":
			return KEY_ALT
		_:
			var found := OS.find_keycode_from_string(name_str)
			return found if found != KEY_NONE else KEY_NONE

func _execute_action(act: Dictionary) -> void:
	var act_type := str(act.get("type", ""))
	match act_type:
		"waitFrames":
			await _await_frames(int(act.get("frames", 0)))
		"key":
			var key_name := str(act.get("key", ""))
			var kc := _keycode_from_name(key_name)
			if kc == KEY_NONE:
				report_error("Unknown key name in replay action: " + key_name)
				return
			var down := InputEventKey.new()
			down.keycode = kc
			down.physical_keycode = kc
			down.pressed = true
			Input.parse_input_event(down)
			await get_tree().process_frame
			var up := InputEventKey.new()
			up.keycode = kc
			up.physical_keycode = kc
			up.pressed = false
			Input.parse_input_event(up)
			await get_tree().process_frame
		"mouseMove":
			var target := _resolve_point(float(act.get("x", 0.0)), float(act.get("y", 0.0)))
			var ev := InputEventMouseMotion.new()
			ev.position = target
			ev.global_position = target
			ev.relative = target - _last_mouse_pos
			_last_mouse_pos = target
			Input.parse_input_event(ev)
			await get_tree().process_frame
		"mouseClick":
			var pos := _resolve_point(float(act.get("x", 0.0)), float(act.get("y", 0.0)))
			var btn := _mouse_button_from_name(str(act.get("button", "left")))
			var mv := InputEventMouseMotion.new()
			mv.position = pos
			mv.global_position = pos
			mv.relative = pos - _last_mouse_pos
			_last_mouse_pos = pos
			Input.parse_input_event(mv)
			await get_tree().process_frame
			var down := InputEventMouseButton.new()
			down.button_index = btn
			down.position = pos
			down.global_position = pos
			down.pressed = true
			Input.parse_input_event(down)
			await get_tree().process_frame
			var up := InputEventMouseButton.new()
			up.button_index = btn
			up.position = pos
			up.global_position = pos
			up.pressed = false
			Input.parse_input_event(up)
			await get_tree().process_frame
		"mouseDrag":
			var p0 := _resolve_point(float(act.get("fromX", 0.0)), float(act.get("fromY", 0.0)))
			var p1 := _resolve_point(float(act.get("toX", 0.0)), float(act.get("toY", 0.0)))
			var steps := maxi(2, int(act.get("steps", 12)))
			var btn := _mouse_button_from_name(str(act.get("button", "left")))
			var down := InputEventMouseButton.new()
			down.button_index = btn
			down.position = p0
			down.global_position = p0
			down.pressed = true
			_last_mouse_pos = p0
			Input.parse_input_event(down)
			await get_tree().process_frame
			for s in range(1, steps + 1):
				var t := float(s) / float(steps)
				var pt := p0.lerp(p1, t)
				var mv := InputEventMouseMotion.new()
				mv.position = pt
				mv.global_position = pt
				mv.relative = pt - _last_mouse_pos
				mv.button_mask = MOUSE_BUTTON_MASK_LEFT if btn == MOUSE_BUTTON_LEFT else (MOUSE_BUTTON_MASK_RIGHT if btn == MOUSE_BUTTON_RIGHT else MOUSE_BUTTON_MASK_MIDDLE)
				_last_mouse_pos = pt
				Input.parse_input_event(mv)
				await get_tree().process_frame
			var up := InputEventMouseButton.new()
			up.button_index = btn
			up.position = p1
			up.global_position = p1
			up.pressed = false
			Input.parse_input_event(up)
			await get_tree().process_frame
		"action":
			var act_name := str(act.get("name", ""))
			if act_name.is_empty():
				report_error("Empty action name in replay action")
				return
			var strength := float(act.get("strength", 1.0))
			var down := InputEventAction.new()
			down.action = act_name
			down.pressed = true
			down.strength = strength
			Input.parse_input_event(down)
			await get_tree().process_frame
			var up := InputEventAction.new()
			up.action = act_name
			up.pressed = false
			up.strength = 0.0
			Input.parse_input_event(up)
			await get_tree().process_frame
		_:
			report_error("Unsupported replay action type: " + act_type)

func _capture_frame(frame_file: String) -> bool:
	if _out_dir.is_empty() or frame_file.is_empty():
		return false
	if frame_file.contains("..") or frame_file.begins_with("/") or frame_file.contains("\\"):
		report_error("Rejected unsafe frameFile: " + frame_file)
		return false
	var target_path := _out_dir.path_join(frame_file)
	var parent_dir := target_path.get_base_dir()
	var mk_err := DirAccess.make_dir_recursive_absolute(parent_dir)
	if mk_err != OK and mk_err != ERR_ALREADY_EXISTS:
		report_error("Cannot create capture dir: " + str(mk_err))
		return false
	var img := get_viewport().get_texture().get_image()
	if img == null or img.is_empty():
		return false
	var err := img.save_png(target_path)
	return err == OK

func _compute_avg_fps(frame_ms: Array[float]) -> float:
	if frame_ms.is_empty():
		return 0.0
	var total := 0.0
	for ms in frame_ms:
		total += ms
	var avg_ms := total / float(frame_ms.size())
	return 1000.0 / avg_ms if avg_ms > 0.001 else 0.0

func _ensure_debug_overlay() -> void:
	if _debug_overlay_layer != null:
		return
	var layer := CanvasLayer.new()
	layer.name = "Pilot2DDebugOverlay"
	layer.layer = 128
	var bg := ColorRect.new()
	bg.color = Color(0.05, 0.07, 0.1, 0.78)
	bg.position = Vector2(12, 12)
	bg.size = Vector2(760, 34)
	bg.mouse_filter = Control.MOUSE_FILTER_IGNORE
	layer.add_child(bg)
	var lbl := Label.new()
	lbl.position = Vector2(22, 18)
	lbl.size = Vector2(740, 24)
	lbl.add_theme_color_override("font_color", Color(0.95, 0.9, 0.45, 1.0))
	lbl.text = "PILOT2D DEBUG"
	lbl.mouse_filter = Control.MOUSE_FILTER_IGNORE
	layer.add_child(lbl)
	get_tree().root.add_child(layer)
	_debug_overlay_layer = layer
	_debug_overlay_label = lbl

func _dispatch_key_event(key_name: String, pressed: bool) -> bool:
	var kc := _keycode_from_name(key_name)
	if kc == KEY_NONE:
		report_error("Unknown key name in replay inputTape: " + key_name)
		return false
	var ev := InputEventKey.new()
	ev.keycode = kc
	ev.physical_keycode = kc
	ev.pressed = pressed
	Input.parse_input_event(ev)
	return true

func _dispatch_action_event(act_name: String, pressed: bool, strength: float = 1.0) -> void:
	if act_name.is_empty():
		return
	if pressed:
		if InputMap.has_action(act_name):
			Input.action_press(act_name, strength)
	else:
		if InputMap.has_action(act_name):
			Input.action_release(act_name)
	var ev := InputEventAction.new()
	ev.action = act_name
	ev.pressed = pressed
	ev.strength = strength if pressed else 0.0
	Input.parse_input_event(ev)

func _release_all_inputs() -> void:
	var held_key_names := _active_held_keys.keys().duplicate()
	for k_name in held_key_names:
		var kc: Key = _active_held_keys[k_name]
		var ev := InputEventKey.new()
		ev.keycode = kc
		ev.physical_keycode = kc
		ev.pressed = false
		Input.parse_input_event(ev)
	_active_held_keys.clear()
	var held_act_names := _active_held_actions.keys().duplicate()
	for a_name in held_act_names:
		_dispatch_action_event(str(a_name), false, 0.0)
	_active_held_actions.clear()

func _sample_action_probe(tick: int) -> Dictionary:
	var out: Dictionary = {
		"frame": tick,
		"state": "unknown",
		"clip": "",
		"phase": "NONE",
		"hitboxRects": [],
		"centroid": null,
	}
	if not _action_probe.is_valid():
		return out
	var raw = _action_probe.call()
	if typeof(raw) != TYPE_DICTIONARY:
		return out
	if raw.has("state"):
		out["state"] = str(raw["state"])
	if raw.has("clip"):
		out["clip"] = str(raw["clip"])
	if raw.has("phase"):
		out["phase"] = str(raw["phase"])
	if raw.has("hitboxRects") and typeof(raw["hitboxRects"]) == TYPE_ARRAY:
		var rects: Array = []
		for r in raw["hitboxRects"]:
			if typeof(r) == TYPE_ARRAY and r.size() == 4:
				rects.append([float(r[0]), float(r[1]), float(r[2]), float(r[3])])
			elif r is Rect2:
				rects.append([r.position.x, r.position.y, r.size.x, r.size.y])
		out["hitboxRects"] = rects
	if raw.has("centroid"):
		var cv = raw["centroid"]
		if cv is Vector2:
			out["centroid"] = [snappedf(cv.x, 0.1), snappedf(cv.y, 0.1)]
		elif typeof(cv) == TYPE_ARRAY and cv.size() == 2:
			out["centroid"] = [snappedf(float(cv[0]), 0.1), snappedf(float(cv[1]), 0.1)]
	return out

func _execute_input_tape(tape: Array, filmstrips: Array = [], cp_id: String = "") -> void:
	var max_frame := 0
	var by_frame: Dictionary = {}
	for raw_entry in tape:
		if typeof(raw_entry) != TYPE_DICTIONARY:
			continue
		var f_idx := maxi(0, int(raw_entry.get("frame", 0)))
		if f_idx > max_frame:
			max_frame = f_idx
		if not by_frame.has(f_idx):
			by_frame[f_idx] = []
		by_frame[f_idx].append(raw_entry)

	var fs_states: Array = []
	for f_spec in filmstrips:
		if typeof(f_spec) != TYPE_DICTIONARY:
			continue
		var fs_id := str(f_spec.get("id", ""))
		var fs_out := str(f_spec.get("output", "action-filmstrip.png"))
		if fs_id.is_empty():
			continue
		var start_f := maxi(0, int(f_spec.get("startFrame", 0)))
		var end_f := maxi(start_f + 1, int(f_spec.get("endFrame", start_f + 1)))
		var step_f := clampi(int(f_spec.get("stepFrames", 1)), 1, 60)
		var max_f := clampi(int(f_spec.get("maxFrames", 16)), 1, 24)
		fs_states.append({
			"id": fs_id,
			"output": fs_out,
			"checkpointId": cp_id,
			"startFrame": start_f,
			"endFrame": end_f,
			"stepFrames": step_f,
			"maxFrames": max_f,
			"frames": [],
		})
		if end_f > max_frame:
			max_frame = end_f

	var pending_release_keys: Array[String] = []
	var pending_release_actions: Array[String] = []

	for tick in range(max_frame + 1):
		# Release single-tick presses from the previous physics frame (unless currently held)
		for pk in pending_release_keys:
			if not _active_held_keys.has(pk):
				_dispatch_key_event(pk, false)
		pending_release_keys.clear()
		for pa in pending_release_actions:
			if not _active_held_actions.has(pa):
				_dispatch_action_event(pa, false, 0.0)
		pending_release_actions.clear()

		if by_frame.has(tick):
			var entries: Array = by_frame[tick]
			for entry in entries:
				if entry.has("holdKeys") and typeof(entry["holdKeys"]) == TYPE_ARRAY:
					var desired_keys: Dictionary = {}
					for raw_k in entry["holdKeys"]:
						var ks := str(raw_k)
						if not ks.is_empty():
							desired_keys[ks] = true
					for old_k in _active_held_keys.keys().duplicate():
						if not desired_keys.has(old_k):
							_dispatch_key_event(str(old_k), false)
							_active_held_keys.erase(old_k)
					for new_k in desired_keys.keys():
						if not _active_held_keys.has(new_k):
							var kc := _keycode_from_name(str(new_k))
							if kc == KEY_NONE:
								report_error("Unknown key name in replay inputTape: " + str(new_k))
							else:
								_dispatch_key_event(str(new_k), true)
								_active_held_keys[str(new_k)] = kc

				if entry.has("pressKeys") and typeof(entry["pressKeys"]) == TYPE_ARRAY:
					for raw_pk in entry["pressKeys"]:
						var pks := str(raw_pk)
						if not pks.is_empty():
							if _dispatch_key_event(pks, true):
								pending_release_keys.append(pks)

				if entry.has("holdActions") and typeof(entry["holdActions"]) == TYPE_ARRAY:
					var desired_acts: Dictionary = {}
					for raw_a in entry["holdActions"]:
						var as_name := str(raw_a)
						if not as_name.is_empty():
							desired_acts[as_name] = true
					for old_a in _active_held_actions.keys().duplicate():
						if not desired_acts.has(old_a):
							_dispatch_action_event(str(old_a), false, 0.0)
							_active_held_actions.erase(old_a)
					for new_a in desired_acts.keys():
						if not _active_held_actions.has(new_a):
							_dispatch_action_event(str(new_a), true, 1.0)
							_active_held_actions[str(new_a)] = true

				if entry.has("pressActions") and typeof(entry["pressActions"]) == TYPE_ARRAY:
					for raw_pa in entry["pressActions"]:
						var pas := str(raw_pa)
						if not pas.is_empty():
							_dispatch_action_event(pas, true, 1.0)
							pending_release_actions.append(pas)

				if entry.has("aimVec") and typeof(entry["aimVec"]) == TYPE_ARRAY and entry["aimVec"].size() == 2:
					var next_aim := Vector2(float(entry["aimVec"][0]), float(entry["aimVec"][1]))
					if next_aim != _aim_vec:
						var prev_aim := _aim_vec
						_aim_vec = next_aim
						var mv := InputEventMouseMotion.new()
						var target := _resolve_point(next_aim.x, next_aim.y) if (next_aim.x >= 0.0 and next_aim.x <= 1.0 and next_aim.y >= 0.0 and next_aim.y <= 1.0) else next_aim
						mv.position = target
						mv.global_position = target
						mv.relative = next_aim - prev_aim
						_last_mouse_pos = target
						Input.parse_input_event(mv)

		await get_tree().physics_frame

		# High-density action filmstrip capture when any active schedule matches `tick`
		var matched_fs: Array = []
		for fs_state in fs_states:
			var s_f := int(fs_state["startFrame"])
			var e_f := int(fs_state["endFrame"])
			var step_f := int(fs_state["stepFrames"])
			var max_f := int(fs_state["maxFrames"])
			var frames_arr: Array = fs_state["frames"]
			if tick >= s_f and tick <= e_f and ((tick - s_f) % step_f == 0) and frames_arr.size() < max_f:
				matched_fs.append(fs_state)
		if not matched_fs.is_empty():
			await RenderingServer.frame_post_draw
			var probe_snap := _sample_action_probe(tick)
			for fs_state in matched_fs:
				var rel_path := ".filmstrip/%s/f_%05d.png" % [str(fs_state["id"]), tick]
				var ok_cap := _capture_frame(rel_path)
				if ok_cap:
					var sample_entry := probe_snap.duplicate(true)
					sample_entry["file"] = rel_path
					fs_state["frames"].append(sample_entry)

	# Persist collected filmstrip schedules into session results
	for fs_state in fs_states:
		var frames_arr: Array = fs_state["frames"]
		if not frames_arr.is_empty():
			_filmstrip_results.append({
				"id": str(fs_state["id"]),
				"output": str(fs_state["output"]),
				"checkpointId": str(fs_state["checkpointId"]),
				"frameCount": frames_arr.size(),
				"frames": frames_arr,
			})

	# Clean release of any remaining single-tick presses and all held inputs
	for pk in pending_release_keys:
		if not _active_held_keys.has(pk):
			_dispatch_key_event(pk, false)
	for pa in pending_release_actions:
		if not _active_held_actions.has(pa):
			_dispatch_action_event(pa, false, 0.0)
	_release_all_inputs()
	await get_tree().process_frame

func _compute_max_frame_ms(frame_ms: Array[float]) -> float:
	if frame_ms.is_empty():
		return 0.0
	var worst := 0.0
	for ms in frame_ms:
		if ms > worst:
			worst = ms
	return worst

func _compute_p99_frame_ms(frame_ms: Array[float]) -> float:
	if frame_ms.is_empty():
		return 0.0
	var sorted := frame_ms.duplicate()
	sorted.sort()
	var idx := mini(sorted.size() - 1, int(floor(float(sorted.size() - 1) * 0.99)))
	return float(sorted[idx])

func _compute_1pct_low_fps(frame_ms: Array[float]) -> float:
	var p99_ms := _compute_p99_frame_ms(frame_ms)
	return 1000.0 / p99_ms if p99_ms > 0.001 else 0.0

func _write_session_telemetry(cp_results: Array) -> void:
	if _out_dir.is_empty():
		return
	var telemetry_file := str(_session_data.get("telemetryFile", "session-telemetry.json"))
	if telemetry_file.is_empty() or telemetry_file.contains("..") or telemetry_file.begins_with("/") or telemetry_file.contains("\\"):
		telemetry_file = "session-telemetry.json"
	var target_path := _out_dir.path_join(telemetry_file)
	var parent_dir := target_path.get_base_dir()
	DirAccess.make_dir_recursive_absolute(parent_dir)

	var vp_size := get_viewport().get_visible_rect().size
	var info := Engine.get_version_info()
	var ver_str := "%d.%d.%d.%s" % [int(info.get("major", 4)), int(info.get("minor", 0)), int(info.get("patch", 0)), str(info.get("status", "stable"))]
	var payload := {
		"engineVersion": "godot-" + ver_str,
		"renderingDriver": RenderingServer.get_current_rendering_driver_name(),
		"renderingMethod": RenderingServer.get_current_rendering_method(),
		"resolution": [int(round(vp_size.x)), int(round(vp_size.y))],
		"warmupFrames": _warmup_frames,
		"startupMs": snappedf(_startup_ms, 0.1),
		"runtimeErrors": _recorded_errors.size(),
		"errorMessages": _recorded_errors,
		"avgFps": snappedf(_compute_avg_fps(_session_frame_ms), 0.01),
		"onePercentLowFps": snappedf(_compute_1pct_low_fps(_session_frame_ms), 0.01),
		"maxFrameSpikeMs": snappedf(_compute_max_frame_ms(_session_frame_ms), 0.01),
		"p99FrameMs": snappedf(_compute_p99_frame_ms(_session_frame_ms), 0.01),
		"maxDrawCalls": _max_draw_calls,
		"checkpoints": cp_results,
	}
	if not _filmstrip_results.is_empty():
		payload["filmstrips"] = _filmstrip_results
	var tmp_path := target_path + ".tmp"
	var f := FileAccess.open(tmp_path, FileAccess.WRITE)
	if f != null:
		f.store_string(JSON.stringify(payload, "\t"))
		f.close()
		DirAccess.rename_absolute(tmp_path, target_path)
