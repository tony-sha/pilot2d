class_name Pilot2DActionFSM
extends Node

## Deterministic 60 Hz 2D combat action finite state machine with:
## - WINDUP -> ACTIVE -> RECOVERY phase progression
## - 120 ms input buffer
## - Configurable cancel windows
## - Coyote time & landing/jump transitions
## - Inspection hook compatible with Pilot2DRunner.register_action_probe()

signal clip_started(clip_name: String)
signal phase_changed(clip_name: String, phase: String, frame: int)
signal hitbox_active(clip_name: String, frame: int, hitboxes: Array)
signal clip_finished(clip_name: String)
signal landed(impact_speed: float)
signal jumped()

const PHASE_NONE := "NONE"
const PHASE_IDLE := "IDLE"
const PHASE_WINDUP := "WINDUP"
const PHASE_ACTIVE := "ACTIVE"
const PHASE_RECOVERY := "RECOVERY"

@export var buffer_duration_sec: float = 0.12
@export var coyote_time_sec: float = 0.10
@export var fixed_hz: float = 60.0
@export var idle_clip_name: String = "idle"
@export var auto_physics_process: bool = false

var _clips: Dictionary = {}
var _current_clip: String = ""
var _current_frame: int = 0
var _current_phase: String = PHASE_IDLE
var _state: String = "idle"
var _frame_accum_sec: float = 0.0
var _clip_frame_timer: float = 0.0
var _clip_elapsed_frames: int = 0
var _active_hitboxes: Array = []

var _buffered_action: String = ""
var _buffered_remaining_sec: float = 0.0

var _grounded: bool = true
var _was_grounded: bool = true
var _coyote_remaining_sec: float = 0.0

func _physics_process(delta: float) -> void:
	if auto_physics_process:
		step_physics(delta)

## Load compiled `pilot2d://schemas/anim-frame-data/v1` JSON directly.
func load_frame_data(json_path: String) -> bool:
	if json_path.is_empty() or not FileAccess.file_exists(json_path):
		return false
	var raw_text := FileAccess.get_file_as_string(json_path)
	var parsed = JSON.parse_string(raw_text)
	if typeof(parsed) != TYPE_DICTIONARY:
		return false
	var clips_dict = parsed.get("clips", {})
	if typeof(clips_dict) != TYPE_DICTIONARY:
		return false
	for clip_key in clips_dict.keys():
		var data = clips_dict[clip_key]
		if typeof(data) == TYPE_DICTIONARY:
			register_clip(str(clip_key), data)
	if _current_clip.is_empty() and _clips.has(idle_clip_name):
		play_clip(idle_clip_name, true)
	return true

## Register or replace a single clip definition dictionary.
func register_clip(clip_name: String, data: Dictionary) -> void:
	if clip_name.is_empty():
		return
	var normalized: Dictionary = {
		"role": str(data.get("role", "static")),
		"fps": maxf(1.0, float(data.get("fps", 12.0))),
		"loop": bool(data.get("loop", false)),
		"frameCount": maxi(1, int(data.get("frameCount", 1))),
		"hitstopFrames": maxi(0, int(data.get("hitstopFrames", 0))),
		"phases": {
			"windupFrames": [],
			"activeFrames": [],
			"recoveryFrames": [],
		},
		"cancelWindows": [],
		"hitboxes": [],
	}
	var raw_phases = data.get("phases", {})
	if typeof(raw_phases) == TYPE_DICTIONARY:
		normalized["phases"]["windupFrames"] = _normalize_int_array(raw_phases.get("windupFrames", []))
		normalized["phases"]["activeFrames"] = _normalize_int_array(raw_phases.get("activeFrames", []))
		normalized["phases"]["recoveryFrames"] = _normalize_int_array(raw_phases.get("recoveryFrames", []))
	var raw_cancels = data.get("cancelWindows", [])
	if typeof(raw_cancels) == TYPE_ARRAY:
		normalized["cancelWindows"] = raw_cancels.duplicate(true)
	var raw_hitboxes = data.get("hitboxes", [])
	if typeof(raw_hitboxes) == TYPE_ARRAY:
		normalized["hitboxes"] = raw_hitboxes.duplicate(true)
	_clips[clip_name] = normalized

func _normalize_int_array(raw_val) -> Array[int]:
	var out: Array[int] = []
	if typeof(raw_val) != TYPE_ARRAY:
		return out
	for item in raw_val:
		out.append(int(item))
	return out

func has_clip(clip_name: String) -> bool:
	return _clips.has(clip_name)

func get_clip_names() -> Array:
	return _clips.keys()

func get_current_clip() -> String:
	return _current_clip

func get_current_frame() -> int:
	return _current_frame

func get_current_phase() -> String:
	return _current_phase

func get_current_hitboxes() -> Array:
	return _active_hitboxes.duplicate(true)

func is_grounded() -> bool:
	return _grounded

## Update grounded state and coyote time timer, emitting landed(impact_speed) on touchdown.
func update_grounded(grounded: bool, delta: float, vertical_velocity: float = 0.0) -> void:
	var dt := maxf(0.0, delta)
	_was_grounded = _grounded
	_grounded = grounded
	if _grounded:
		_coyote_remaining_sec = coyote_time_sec
		if not _was_grounded:
			landed.emit(absf(vertical_velocity))
	else:
		_coyote_remaining_sec = maxf(0.0, _coyote_remaining_sec - dt)

func can_coyote_jump() -> bool:
	return _grounded or _coyote_remaining_sec > 0.0

func trigger_jump() -> bool:
	if not can_coyote_jump():
		return false
	_grounded = false
	_coyote_remaining_sec = 0.0
	jumped.emit()
	return true

## Buffer an action input for `buffer_duration_sec` (default 120 ms).
func buffer_action(action: String) -> void:
	if action.is_empty():
		return
	_buffered_action = action
	_buffered_remaining_sec = maxf(0.0, buffer_duration_sec)

func get_buffered_action() -> String:
	return _buffered_action

func consume_buffered_action() -> String:
	var act := _buffered_action
	_buffered_action = ""
	_buffered_remaining_sec = 0.0
	return act

## True when current clip/frame allows canceling into `action`.
func can_cancel_into(action: String) -> bool:
	if action.is_empty() or not _clips.has(action):
		return false
	if _current_clip.is_empty() or not _clips.has(_current_clip):
		return true
	var clip: Dictionary = _clips[_current_clip]
	var role := str(clip.get("role", "static"))
	if role == "idle" or role == "locomotion" or role == "static":
		return true
	var windows: Array = clip.get("cancelWindows", [])
	for raw_win in windows:
		if typeof(raw_win) != TYPE_DICTIONARY:
			continue
		var from_f := int(raw_win.get("fromFrame", 0))
		var to_f := int(raw_win.get("toFrame", -1))
		if _current_frame >= from_f and _current_frame <= to_f:
			var allowed = raw_win.get("allowActions", [])
			if typeof(allowed) == TYPE_ARRAY:
				for raw_a in allowed:
					var a_str := str(raw_a)
					if a_str == action or a_str == "*":
						return true
	return false

## Attempt to start or cancel into `action`. If blocked right now, buffers it.
func request_action(action: String) -> bool:
	if action.is_empty() or not _clips.has(action):
		return false
	if can_cancel_into(action):
		consume_buffered_action()
		return play_clip(action, true)
	buffer_action(action)
	return false

## Begin playing a registered clip immediately.
func play_clip(clip_name: String, force: bool = false) -> bool:
	if not _clips.has(clip_name):
		return false
	if not force and _current_clip == clip_name:
		return true
	_current_clip = clip_name
	_current_frame = 0
	_clip_frame_timer = 0.0
	_clip_elapsed_frames = 0
	var clip: Dictionary = _clips[clip_name]
	_state = str(clip.get("role", "static"))
	_current_phase = _resolve_phase(clip, 0)
	_active_hitboxes = _resolve_hitboxes(clip, 0)
	clip_started.emit(clip_name)
	phase_changed.emit(clip_name, _current_phase, 0)
	if not _active_hitboxes.is_empty():
		hitbox_active.emit(clip_name, 0, _active_hitboxes.duplicate(true))
	return true

## Advance FSM deterministically using `fixed_hz` accumulator (default 60 Hz).
func step_physics(delta: float) -> void:
	var dt := maxf(0.0, delta)
	if _buffered_remaining_sec > 0.0:
		_buffered_remaining_sec = maxf(0.0, _buffered_remaining_sec - dt)
		if _buffered_remaining_sec <= 0.0:
			_buffered_action = ""

	if not _buffered_action.is_empty() and can_cancel_into(_buffered_action):
		var next_act := consume_buffered_action()
		play_clip(next_act, true)
		return

	var tick_sec := 1.0 / maxf(1.0, fixed_hz)
	_frame_accum_sec += dt
	while _frame_accum_sec >= tick_sec - 0.000001:
		_frame_accum_sec -= tick_sec
		_advance_single_tick(tick_sec)

func _advance_single_tick(tick_sec: float) -> void:
	if _current_clip.is_empty() or not _clips.has(_current_clip):
		return
	var clip: Dictionary = _clips[_current_clip]
	var fps := maxf(1.0, float(clip.get("fps", 12.0)))
	var frame_dur := 1.0 / fps
	_clip_frame_timer += tick_sec
	_clip_elapsed_frames += 1

	if _clip_frame_timer + 0.000001 < frame_dur:
		return
	_clip_frame_timer -= frame_dur

	var frame_count := maxi(1, int(clip.get("frameCount", 1)))
	var next_frame := _current_frame + 1
	if next_frame >= frame_count:
		if bool(clip.get("loop", false)):
			next_frame = 0
		else:
			var finished_name := _current_clip
			clip_finished.emit(finished_name)
			if not _buffered_action.is_empty() and _clips.has(_buffered_action):
				var queued := consume_buffered_action()
				play_clip(queued, true)
			elif _clips.has(idle_clip_name) and finished_name != idle_clip_name:
				play_clip(idle_clip_name, true)
			else:
				_current_frame = frame_count - 1
				_current_phase = PHASE_IDLE
				_state = "idle"
				_active_hitboxes = []
			return

	_current_frame = next_frame
	var next_phase := _resolve_phase(clip, _current_frame)
	var phase_did_change := next_phase != _current_phase
	_current_phase = next_phase
	_active_hitboxes = _resolve_hitboxes(clip, _current_frame)

	if phase_did_change:
		phase_changed.emit(_current_clip, _current_phase, _current_frame)
	if not _active_hitboxes.is_empty():
		hitbox_active.emit(_current_clip, _current_frame, _active_hitboxes.duplicate(true))

	if not _buffered_action.is_empty() and can_cancel_into(_buffered_action):
		var cancel_act := consume_buffered_action()
		play_clip(cancel_act, true)

func _resolve_phase(clip: Dictionary, frame_idx: int) -> String:
	var phases: Dictionary = clip.get("phases", {})
	var windup: Array = phases.get("windupFrames", [])
	var active: Array = phases.get("activeFrames", [])
	var recovery: Array = phases.get("recoveryFrames", [])
	if windup.has(frame_idx):
		return PHASE_WINDUP
	if active.has(frame_idx):
		return PHASE_ACTIVE
	if recovery.has(frame_idx):
		return PHASE_RECOVERY
	var role := str(clip.get("role", "static"))
	if role == "idle":
		return PHASE_IDLE
	return PHASE_NONE

func _resolve_hitboxes(clip: Dictionary, frame_idx: int) -> Array:
	var out: Array = []
	var hbs: Array = clip.get("hitboxes", [])
	for raw_hb in hbs:
		if typeof(raw_hb) != TYPE_DICTIONARY:
			continue
		if int(raw_hb.get("frame", -1)) == frame_idx:
			out.append(raw_hb.duplicate(true))
	return out

## Return structured inspection snapshot compatible with Pilot2DRunner.register_action_probe().
func get_debug_state() -> Dictionary:
	var any_cancel := false
	if not _current_clip.is_empty() and _clips.has(_current_clip):
		var clip: Dictionary = _clips[_current_clip]
		var role := str(clip.get("role", "static"))
		if role == "idle" or role == "locomotion" or role == "static":
			any_cancel = true
		else:
			for raw_win in clip.get("cancelWindows", []):
				if typeof(raw_win) != TYPE_DICTIONARY:
					continue
				if _current_frame >= int(raw_win.get("fromFrame", 0)) and _current_frame <= int(raw_win.get("toFrame", -1)):
					any_cancel = true
					break
	return {
		"state": _state,
		"clip": _current_clip,
		"phase": _current_phase,
		"frame": _current_frame,
		"hitboxes": _active_hitboxes.duplicate(true),
		"bufferedAction": _buffered_action,
		"cancelable": any_cancel,
	}
