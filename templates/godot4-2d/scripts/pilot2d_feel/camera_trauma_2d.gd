class_name Pilot2DCameraTrauma2D
extends Camera2D

## Trauma-based directional camera shake and zoom punch with deterministic RNG.

@export var trauma_decay: float = 1.8
@export var max_offset: Vector2 = Vector2(18.0, 12.0)
@export var max_rotation_rad: float = 0.035
@export var max_zoom_punch: float = 0.045

var _trauma: float = 0.0
var _base_zoom: Vector2 = Vector2.ONE
var _base_offset: Vector2 = Vector2.ZERO
var _rng: RandomNumberGenerator = RandomNumberGenerator.new()

func _ready() -> void:
	_base_zoom = zoom
	_base_offset = offset
	_rng.seed = 1001

func set_rng_seed(seed_value: int) -> void:
	_rng.seed = seed_value

func add_trauma(amount: float) -> void:
	_trauma = clampf(_trauma + amount, 0.0, 1.0)

func reset_trauma() -> void:
	_trauma = 0.0
	offset = _base_offset
	rotation = 0.0
	zoom = _base_zoom

func _process(delta: float) -> void:
	if _trauma <= 0.0:
		return
	_trauma = maxf(0.0, _trauma - trauma_decay * delta)
	var shake := _trauma * _trauma
	offset = _base_offset + Vector2(
		_rng.randf_range(-1.0, 1.0) * max_offset.x * shake,
		_rng.randf_range(-1.0, 1.0) * max_offset.y * shake
	)
	rotation = _rng.randf_range(-1.0, 1.0) * max_rotation_rad * shake
	var z := 1.0 + max_zoom_punch * shake
	zoom = _base_zoom * z
	if _trauma == 0.0:
		offset = _base_offset
		rotation = 0.0
		zoom = _base_zoom
