class_name Pilot2DFoleyPlayer2D
extends Node

## Multi-variation SFX pool with pitch/dB jitter and cooldown gating,
## plus smooth dual-player crossfade ambience controller.

@export var pool_size: int = 8
@export var sfx_bus: StringName = &"Master"
@export var ambience_bus: StringName = &"Master"

var _sfx_pool: Array[AudioStreamPlayer] = []
var _amb_a: AudioStreamPlayer = null
var _amb_b: AudioStreamPlayer = null
var _active_amb: AudioStreamPlayer = null
var _cooldowns_msec: Dictionary = {}
var _rng := RandomNumberGenerator.new()
var _amb_tween: Tween = null


func _ready() -> void:
	_rng.seed = 2048
	_ensure_players()


func _ensure_players() -> void:
	if _sfx_pool.is_empty():
		var count := clampi(pool_size, 2, 24)
		for i in range(count):
			var p := AudioStreamPlayer.new()
			p.name = "Pilot2DSfxPool_%d" % i
			p.bus = sfx_bus
			add_child(p)
			_sfx_pool.append(p)
	if _amb_a == null:
		_amb_a = AudioStreamPlayer.new()
		_amb_a.name = "Pilot2DAmbienceA"
		_amb_a.bus = ambience_bus
		_amb_a.volume_db = -80.0
		add_child(_amb_a)
	if _amb_b == null:
		_amb_b = AudioStreamPlayer.new()
		_amb_b.name = "Pilot2DAmbienceB"
		_amb_b.bus = ambience_bus
		_amb_b.volume_db = -80.0
		add_child(_amb_b)
	if _active_amb == null:
		_active_amb = _amb_a


func set_rng_seed(seed_value: int) -> void:
	_rng.seed = seed_value


func play_varied(
	streams: Array,
	pitch_jitter: float = 0.08,
	db_jitter: float = 1.5,
	cooldown_sec: float = 0.04,
	group_key: StringName = &"default",
	base_volume_db: float = 0.0
) -> AudioStreamPlayer:
	if streams.is_empty():
		return null
	_ensure_players()

	var now_msec := Time.get_ticks_msec()
	var last_msec: int = _cooldowns_msec.get(group_key, -100000)
	if cooldown_sec > 0.0 and float(now_msec - last_msec) < cooldown_sec * 1000.0:
		return null

	var idx := _rng.randi_range(0, streams.size() - 1)
	var stream := streams[idx] as AudioStream
	if stream == null:
		return null

	var chosen: AudioStreamPlayer = null
	for p in _sfx_pool:
		if not p.playing:
			chosen = p
			break
	if chosen == null:
		chosen = _sfx_pool[0]

	var p_jit := clampf(pitch_jitter if is_finite(pitch_jitter) else 0.08, 0.0, 0.45)
	var d_jit := clampf(db_jitter if is_finite(db_jitter) else 1.5, 0.0, 8.0)
	var base_db := clampf(base_volume_db if is_finite(base_volume_db) else 0.0, -80.0, 24.0)
	chosen.stream = stream
	chosen.pitch_scale = clampf(1.0 + _rng.randf_range(-p_jit, p_jit), 0.5, 2.0)
	chosen.volume_db = clampf(base_db + _rng.randf_range(-d_jit, d_jit), -80.0, 24.0)
	_cooldowns_msec[group_key] = now_msec
	if is_inside_tree():
		chosen.play()
	return chosen


func crossfade_ambience(
	stream: AudioStream,
	fade_sec: float = 0.8,
	target_db: float = -6.0
) -> void:
	_ensure_players()
	var incoming: AudioStreamPlayer = _amb_b if _active_amb == _amb_a else _amb_a
	var outgoing: AudioStreamPlayer = _active_amb
	_active_amb = incoming

	if _amb_tween != null and _amb_tween.is_valid():
		_amb_tween.kill()
		_amb_tween = null

	incoming.stream = stream
	if stream == null:
		if outgoing != null:
			outgoing.stop()
		return

	if fade_sec <= 0.001 or not is_inside_tree():
		incoming.volume_db = target_db
		if is_inside_tree():
			incoming.play()
		if outgoing != null:
			outgoing.stop()
			outgoing.volume_db = -80.0
		return

	incoming.volume_db = -80.0
	incoming.play()
	_amb_tween = create_tween()
	_amb_tween.set_parallel(true)
	_amb_tween.tween_property(incoming, "volume_db", target_db, fade_sec).set_trans(Tween.TRANS_SINE).set_ease(Tween.EASE_OUT)
	if outgoing != null and outgoing.playing:
		_amb_tween.tween_property(outgoing, "volume_db", -80.0, fade_sec).set_trans(Tween.TRANS_SINE).set_ease(Tween.EASE_IN)
		_amb_tween.chain().tween_callback(outgoing.stop)
