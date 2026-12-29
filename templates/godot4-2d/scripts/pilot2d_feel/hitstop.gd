class_name Pilot2DHitstop
extends Node

## Deterministic frame-counted hitstop (time freeze) primitive for 2D game feel.

var _remaining_frames: int = 0
var _previous_time_scale: float = 1.0
var _active: bool = false

func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS

func trigger(frames: int, time_scale: float = 0.05) -> void:
	if frames <= 0:
		return
	if not _active:
		_previous_time_scale = Engine.time_scale
		_active = true
	_remaining_frames = maxi(_remaining_frames, frames)
	Engine.time_scale = clampf(time_scale, 0.0, 1.0)

func is_active() -> bool:
	return _active

func clear() -> void:
	if _active:
		Engine.time_scale = _previous_time_scale
		_active = false
		_remaining_frames = 0

func _process(_delta: float) -> void:
	if not _active:
		return
	_remaining_frames -= 1
	if _remaining_frames <= 0:
		clear()

func _exit_tree() -> void:
	clear()
