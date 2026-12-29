class_name Pilot2DSlashArc2D
extends Node2D

## Pure procedural _draw() weapon slash crescent ribbon & geometric parry burst.
## Zero external textures required.

@export var default_segments: int = 20
@export var auto_process: bool = true

var _slashes: Array[Dictionary] = []
var _bursts: Array[Dictionary] = []

func _process(delta: float) -> void:
	if auto_process:
		step(delta)

## Spawn a tapered crescent slash ribbon with animated sweep and fade.
## params: { radius, thickness, start_angle, end_angle, facing, duration_sec, core_color, edge_color, offset }
func trigger_slash(params: Dictionary = {}) -> void:
	var slash: Dictionary = {
		"radius": maxf(8.0, float(params.get("radius", 68.0))),
		"thickness": maxf(2.0, float(params.get("thickness", 20.0))),
		"start_angle": float(params.get("start_angle", -1.25)),
		"end_angle": float(params.get("end_angle", 1.1)),
		"facing": -1.0 if float(params.get("facing", 1.0)) < 0.0 else 1.0,
		"duration": maxf(0.03, float(params.get("duration_sec", 0.22))),
		"elapsed": 0.0,
		"core_color": params.get("core_color", Color(1.0, 0.97, 0.88, 0.96)),
		"edge_color": params.get("edge_color", Color(0.95, 0.36, 0.24, 0.82)),
		"offset": params.get("offset", Vector2.ZERO),
	}
	_slashes.append(slash)
	queue_redraw()

## Spawn a crisp geometric 4-point star + radial shockwave ring parry burst.
func trigger_parry_burst(
	pos: Vector2 = Vector2.ZERO,
	color: Color = Color(1.0, 0.93, 0.62, 1.0),
	duration_sec: float = 0.24,
	radius: float = 52.0
) -> void:
	var burst: Dictionary = {
		"pos": pos,
		"color": color,
		"duration": maxf(0.03, duration_sec),
		"elapsed": 0.0,
		"radius": maxf(10.0, radius),
	}
	_bursts.append(burst)
	queue_redraw()

## Advance active slash/burst animations (callable directly in headless tests).
func step(delta: float) -> void:
	var dt := maxf(0.0, delta)
	var changed := false
	for i in range(_slashes.size() - 1, -1, -1):
		var s: Dictionary = _slashes[i]
		s["elapsed"] = float(s["elapsed"]) + dt
		changed = true
		if float(s["elapsed"]) >= float(s["duration"]):
			_slashes.remove_at(i)
	for i in range(_bursts.size() - 1, -1, -1):
		var b: Dictionary = _bursts[i]
		b["elapsed"] = float(b["elapsed"]) + dt
		changed = true
		if float(b["elapsed"]) >= float(b["duration"]):
			_bursts.remove_at(i)
	if changed:
		queue_redraw()

func clear() -> void:
	_slashes.clear()
	_bursts.clear()
	queue_redraw()

func is_active() -> bool:
	return not _slashes.is_empty() or not _bursts.is_empty()

func get_active_slash_count() -> int:
	return _slashes.size()

func get_active_burst_count() -> int:
	return _bursts.size()

func _draw() -> void:
	for s in _slashes:
		_draw_slash_ribbon(s)
	for b in _bursts:
		_draw_parry_burst(b)

func _draw_slash_ribbon(s: Dictionary) -> void:
	var t := clampf(float(s["elapsed"]) / maxf(0.001, float(s["duration"])), 0.0, 1.0)
	var fade := pow(1.0 - t, 1.35)
	var radius := float(s["radius"])
	var max_thick := float(s["thickness"]) * (0.65 + 0.55 * sin(minf(1.0, t * 2.2) * PI * 0.5))
	var start_a := float(s["start_angle"])
	var end_a := float(s["end_angle"])
	var facing := float(s["facing"])
	var offset: Vector2 = s["offset"]

	# Sweep head advances quickly, tail follows for whip-like crescent feel
	var head_t := minf(1.0, t * 2.4)
	var tail_t := maxf(0.0, (t - 0.18) * 1.25)
	var cur_start := lerpf(start_a, end_a, tail_t)
	var cur_end := lerpf(start_a, end_a, head_t)
	if absf(cur_end - cur_start) < 0.02:
		return

	var segs := maxi(6, default_segments)
	var outer_edge := PackedVector2Array()
	var inner_edge := PackedVector2Array()
	var core_outer := PackedVector2Array()
	var core_inner := PackedVector2Array()

	for i in range(segs + 1):
		var u := float(i) / float(segs)
		var ang := lerpf(cur_start, cur_end, u)
		var dir := Vector2(cos(ang) * facing, sin(ang))
		var taper := sin(u * PI)
		var half_w := max_thick * taper * 0.5
		var center_pt := offset + dir * radius
		outer_edge.append(center_pt + dir * half_w)
		inner_edge.append(center_pt - dir * half_w)
		core_outer.append(center_pt + dir * (half_w * 0.42))
		core_inner.append(center_pt - dir * (half_w * 0.42))

	var edge_poly := PackedVector2Array()
	var core_poly := PackedVector2Array()
	for pt in outer_edge:
		edge_poly.append(pt)
	for i in range(inner_edge.size() - 1, -1, -1):
		edge_poly.append(inner_edge[i])
	for pt in core_outer:
		core_poly.append(pt)
	for i in range(core_inner.size() - 1, -1, -1):
		core_poly.append(core_inner[i])

	var edge_col: Color = s["edge_color"]
	var core_col: Color = s["core_color"]
	draw_colored_polygon(edge_poly, Color(edge_col.r, edge_col.g, edge_col.b, edge_col.a * fade))
	draw_colored_polygon(core_poly, Color(core_col.r, core_col.g, core_col.b, core_col.a * fade))

func _draw_parry_burst(b: Dictionary) -> void:
	var t := clampf(float(b["elapsed"]) / maxf(0.001, float(b["duration"])), 0.0, 1.0)
	var fade := 1.0 - t
	var pos: Vector2 = b["pos"]
	var col: Color = b["color"]
	var base_r := float(b["radius"])

	# Expanding radial shockwave ring
	var ring_r := base_r * (0.28 + 0.95 * t)
	var ring_w := maxf(1.5, 6.0 * (1.0 - t))
	draw_arc(pos, ring_r, 0.0, TAU, 32, Color(col.r, col.g, col.b, col.a * fade * 0.85), ring_w)

	# Crisp 4-point diamond star burst
	var star_len := base_r * (0.85 + 0.35 * sin(t * PI))
	var inner_len := star_len * 0.16 * (1.0 - 0.5 * t)
	var star_poly := PackedVector2Array([
		pos + Vector2(0.0, -star_len),
		pos + Vector2(inner_len, -inner_len),
		pos + Vector2(star_len, 0.0),
		pos + Vector2(inner_len, inner_len),
		pos + Vector2(0.0, star_len),
		pos + Vector2(-inner_len, inner_len),
		pos + Vector2(-star_len, 0.0),
		pos + Vector2(-inner_len, -inner_len),
	])
	draw_colored_polygon(star_poly, Color(col.r, col.g, col.b, col.a * fade))
