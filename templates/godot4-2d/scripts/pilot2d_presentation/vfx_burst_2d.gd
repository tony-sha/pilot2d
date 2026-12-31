class_name Pilot2DVfx2D
extends Node2D

## Procedural zero-dependency 2D VFX helpers: soft-edge impact rings, directional spark
## and dust bursts, footstep puffs, and tapered velocity-smoothed motion ribbons.
## All spawned VFX auto-free cleanly with zero orphan nodes.

static var _soft_dot_tex: Texture2D = null
static var _ring_tex: Texture2D = null


class MotionRibbon extends Line2D:
	var max_points: int = 14
	var smoothing: float = 0.65
	var max_point_age: float = 0.25
	var auto_free_after: float = 0.0
	var _elapsed: float = 0.0
	var _idle_time: float = 0.0
	var _point_times: Array[float] = []

	func _init(
		trail_max_points: int = 14,
		trail_width: float = 18.0,
		trail_color: Color = Color(1.0, 0.90, 0.64, 0.85)
	) -> void:
		max_points = clampi(trail_max_points, 3, 64)
		width = trail_width
		default_color = trail_color
		joint_mode = Line2D.LINE_JOINT_ROUND
		begin_cap_mode = Line2D.LINE_CAP_ROUND
		end_cap_mode = Line2D.LINE_CAP_ROUND
		antialiased = true
		top_level = true

		var curve := Curve.new()
		curve.add_point(Vector2(0.0, 0.0))
		curve.add_point(Vector2(0.32, 0.52))
		curve.add_point(Vector2(0.62, 1.0))
		curve.add_point(Vector2(0.86, 0.42))
		curve.add_point(Vector2(1.0, 0.0))
		width_curve = curve

		var grad := Gradient.new()
		grad.set_offset(0, 0.0)
		grad.set_color(0, Color(trail_color.r, trail_color.g, trail_color.b, 0.0))
		grad.add_point(0.62, Color(trail_color.r, trail_color.g, trail_color.b, trail_color.a))
		grad.set_offset(grad.get_point_count() - 1, 1.0)
		grad.set_color(grad.get_point_count() - 1, Color(1.0, 0.96, 0.88, 0.0))
		gradient = grad

	func push_point(world_pos: Vector2) -> void:
		if not is_finite(world_pos.x) or not is_finite(world_pos.y):
			return
		var pt := world_pos
		if get_point_count() > 0:
			var prev := get_point_position(get_point_count() - 1)
			pt = prev.lerp(world_pos, clampf(smoothing, 0.1, 1.0))
		add_point(pt)
		_point_times.append(_elapsed)
		_idle_time = 0.0
		while get_point_count() > max_points:
			remove_point(0)
			if _point_times.size() > 0:
				_point_times.remove_at(0)

	func clear_ribbon() -> void:
		clear_points()
		_point_times.clear()
		_elapsed = 0.0
		_idle_time = 0.0

	func _process(delta: float) -> void:
		if not is_finite(delta) or delta <= 0.0:
			return
		_elapsed += delta
		var cutoff := maxf(0.0, max_point_age)
		while _point_times.size() > 0 and get_point_count() > 0 and (_elapsed - _point_times[0]) > cutoff:
			remove_point(0)
			_point_times.remove_at(0)
		if get_point_count() == 0 and auto_free_after > 0.0:
			_idle_time += delta
			if _idle_time >= auto_free_after:
				queue_free()


static func _get_soft_dot_tex() -> Texture2D:
	if _soft_dot_tex != null:
		return _soft_dot_tex
	var dim := 24
	var img := Image.create(dim, dim, false, Image.FORMAT_RGBA8)
	var c := (float(dim) - 1.0) * 0.5
	for y in range(dim):
		for x in range(dim):
			var d := Vector2(float(x) - c, float(y) - c).length() / maxf(c, 1.0)
			var a := clampf(1.0 - d, 0.0, 1.0)
			a = a * a
			img.set_pixel(x, y, Color(1.0, 1.0, 1.0, a))
	_soft_dot_tex = ImageTexture.create_from_image(img)
	return _soft_dot_tex


static func _get_ring_tex() -> Texture2D:
	if _ring_tex != null:
		return _ring_tex
	var dim := 96
	var img := Image.create(dim, dim, false, Image.FORMAT_RGBA8)
	var c := (float(dim) - 1.0) * 0.5
	for y in range(dim):
		for x in range(dim):
			var d := Vector2(float(x) - c, float(y) - c).length() / maxf(c, 1.0)
			var band := absf(d - 0.80)
			var a := clampf(1.0 - band / 0.16, 0.0, 1.0)
			a = a * a * (3.0 - 2.0 * a)
			img.set_pixel(x, y, Color(1.0, 1.0, 1.0, a))
	_ring_tex = ImageTexture.create_from_image(img)
	return _ring_tex


static func spawn_impact_ring(
	parent: Node2D,
	world_pos: Vector2,
	color: Color = Color(1.0, 0.88, 0.56, 0.90),
	max_radius_px: float = 64.0,
	duration_sec: float = 0.28
) -> Sprite2D:
	if parent == null or not is_instance_valid(parent):
		return null
	var ring := Sprite2D.new()
	ring.name = "Pilot2DImpactRing"
	ring.texture = _get_ring_tex()
	ring.modulate = color
	ring.scale = Vector2(0.18, 0.18)
	parent.add_child(ring)
	ring.global_position = world_pos

	var target_scale := maxf(0.25, max_radius_px / 48.0)
	if ring.is_inside_tree():
		var tw := ring.create_tween()
		tw.set_parallel(true)
		tw.tween_property(ring, "scale", Vector2(target_scale, target_scale), maxf(0.08, duration_sec)).set_trans(Tween.TRANS_CUBIC).set_ease(Tween.EASE_OUT)
		tw.tween_property(ring, "modulate:a", 0.0, maxf(0.08, duration_sec)).set_trans(Tween.TRANS_QUAD).set_ease(Tween.EASE_IN)
		tw.chain().tween_callback(ring.queue_free)
	return ring


static func spawn_spark_burst(
	parent: Node2D,
	world_pos: Vector2,
	direction: Vector2 = Vector2.RIGHT,
	color: Color = Color(1.0, 0.86, 0.46, 1.0),
	count: int = 14,
	speed: float = 260.0
) -> CPUParticles2D:
	if parent == null or not is_instance_valid(parent):
		return null
	var p := CPUParticles2D.new()
	p.name = "Pilot2DSparkBurst"
	p.texture = _get_soft_dot_tex()
	p.one_shot = true
	p.explosiveness = 0.94
	p.amount = clampi(count, 4, 80)
	p.lifetime = 0.42
	p.direction = direction.normalized() if direction.length_squared() > 0.0001 else Vector2.RIGHT
	p.spread = 54.0
	p.gravity = Vector2(0.0, 380.0)
	p.initial_velocity_min = speed * 0.45
	p.initial_velocity_max = speed * 1.15
	p.scale_amount_min = 0.16
	p.scale_amount_max = 0.42
	p.color = color

	var grad := Gradient.new()
	grad.set_offset(0, 0.0)
	grad.set_color(0, Color(1.0, 1.0, 1.0, 1.0))
	grad.set_offset(1, 1.0)
	grad.set_color(1, Color(1.0, 0.65, 0.25, 0.0))
	p.color_ramp = grad

	parent.add_child(p)
	p.global_position = world_pos
	p.emitting = true
	if p.is_inside_tree():
		var tw := p.create_tween()
		tw.tween_interval(p.lifetime + 0.2)
		tw.tween_callback(p.queue_free)
	return p


static func spawn_dust_puff(
	parent: Node2D,
	world_pos: Vector2,
	color: Color = Color(0.82, 0.76, 0.68, 0.56),
	count: int = 8
) -> CPUParticles2D:
	if parent == null or not is_instance_valid(parent):
		return null
	var p := CPUParticles2D.new()
	p.name = "Pilot2DDustPuff"
	p.texture = _get_soft_dot_tex()
	p.one_shot = true
	p.explosiveness = 0.85
	p.amount = clampi(count, 3, 40)
	p.lifetime = 0.58
	p.direction = Vector2(0.0, -1.0)
	p.spread = 76.0
	p.gravity = Vector2(0.0, -28.0)
	p.initial_velocity_min = 24.0
	p.initial_velocity_max = 68.0
	p.scale_amount_min = 0.55
	p.scale_amount_max = 1.25
	p.color = color

	var grad := Gradient.new()
	grad.set_offset(0, 0.0)
	grad.set_color(0, Color(1.0, 1.0, 1.0, 0.9))
	grad.set_offset(1, 1.0)
	grad.set_color(1, Color(1.0, 1.0, 1.0, 0.0))
	p.color_ramp = grad

	parent.add_child(p)
	p.global_position = world_pos
	p.emitting = true
	if p.is_inside_tree():
		var tw := p.create_tween()
		tw.tween_interval(p.lifetime + 0.25)
		tw.tween_callback(p.queue_free)
	return p


static func spawn_footstep_puff(
	parent: Node2D,
	world_pos: Vector2,
	facing: float = 1.0
) -> CPUParticles2D:
	var p := spawn_dust_puff(parent, world_pos, Color(0.84, 0.78, 0.68, 0.44), 5)
	if p != null:
		p.direction = Vector2(-signf(facing) if facing != 0.0 else -1.0, -0.45).normalized()
		p.spread = 32.0
		p.lifetime = 0.36
		p.initial_velocity_min = 16.0
		p.initial_velocity_max = 42.0
	return p


static func create_motion_ribbon(
	parent: Node2D,
	max_points: int = 14,
	width: float = 18.0,
	color: Color = Color(1.0, 0.90, 0.64, 0.85)
) -> MotionRibbon:
	var ribbon := MotionRibbon.new(max_points, width, color)
	ribbon.name = "Pilot2DMotionRibbon"
	if parent != null and is_instance_valid(parent):
		parent.add_child(ribbon)
	return ribbon
