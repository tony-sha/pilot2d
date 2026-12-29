class_name Pilot2DSecondaryMotion2D
extends Node

## Reusable 2D secondary motion rig providing:
## - Spring-damper velocity follow-through for tails, capes, hair, ears, or props
## - Subtle organic breathing scale/sway with per-part phase offsets
## - Safe delta clamping and freed-node pruning (zero synchronous remove_child in _exit_tree)

var _parts: Array[Dictionary] = []

## Register a Node2D attachment with spring-damper and breathing parameters.
func register_part(node: Node2D, config: Dictionary = {}) -> void:
	if node == null or not is_instance_valid(node):
		return
	var entry := {
		"node": node,
		"base_rotation": node.rotation,
		"base_scale": node.scale,
		"stiffness": maxf(1.0, float(config.get("stiffness", 180.0))),
		"damping": maxf(0.1, float(config.get("damping", 16.0))),
		"velocity_lag": float(config.get("velocity_lag", 0.0022)),
		"max_angle_deg": clampf(float(config.get("max_angle_deg", 22.0)), 0.0, 90.0),
		"breath_amp": clampf(float(config.get("breath_amp", 0.025)), 0.0, 0.25),
		"breath_hz": clampf(float(config.get("breath_hz", 0.8)), 0.0, 10.0),
		"phase": float(config.get("phase_offset", 0.0)),
		"angle": 0.0,
		"angular_vel": 0.0,
	}
	for i in range(_parts.size()):
		var existing = _parts[i].get("node", null)
		if existing == node:
			entry["base_rotation"] = float(_parts[i].get("base_rotation", node.rotation))
			entry["base_scale"] = _parts[i].get("base_scale", node.scale)
			_parts[i] = entry
			return
	_parts.append(entry)

## Unregister a previously registered Node2D and restore its base transform if valid.
func unregister_part(node: Node2D) -> void:
	for i in range(_parts.size() - 1, -1, -1):
		var raw_target = _parts[i].get("node", null)
		if raw_target == node:
			if raw_target != null and is_instance_valid(raw_target):
				var target: Node2D = raw_target as Node2D
				target.rotation = float(_parts[i].get("base_rotation", 0.0))
				target.scale = _parts[i].get("base_scale", Vector2.ONE)
			_parts.remove_at(i)

## Clear all registered secondary motion parts and restore valid transforms.
func clear_parts() -> void:
	_restore_all()
	_parts.clear()

## Advance all registered spring-damper & breathing parts deterministically.
func step(parent_velocity: Vector2, delta: float) -> void:
	if not is_finite(delta) or delta <= 0.0:
		return
	var dt := clampf(delta, 0.0, 0.05)
	var vx := parent_velocity.x if is_finite(parent_velocity.x) else 0.0
	var vy := parent_velocity.y if is_finite(parent_velocity.y) else 0.0

	for i in range(_parts.size() - 1, -1, -1):
		var entry: Dictionary = _parts[i]
		var raw_node = entry.get("node", null)
		if raw_node == null or not is_instance_valid(raw_node):
			_parts.remove_at(i)
			continue
		var node: Node2D = raw_node as Node2D

		var max_rad := deg_to_rad(float(entry["max_angle_deg"]))
		var stiffness := float(entry["stiffness"])
		var damping := float(entry["damping"])
		var vel_lag := float(entry["velocity_lag"])
		var breath_amp := float(entry["breath_amp"])
		var breath_hz := float(entry["breath_hz"])
		var phase := float(entry["phase"]) + dt * TAU * breath_hz
		entry["phase"] = phase

		var sway_target := sin(phase) * minf(0.04, max_rad * 0.12)
		var lag_target := (-vx + vy * 0.25) * vel_lag
		var target_angle := clampf(lag_target + sway_target, -max_rad, max_rad)

		var angle := float(entry["angle"])
		var ang_vel := float(entry["angular_vel"])
		var accel := (target_angle - angle) * stiffness - ang_vel * damping
		ang_vel += accel * dt
		angle = clampf(angle + ang_vel * dt, -max_rad * 1.25, max_rad * 1.25)
		entry["angle"] = angle
		entry["angular_vel"] = ang_vel

		var breath := sin(phase) * breath_amp
		var base_scale: Vector2 = entry["base_scale"]
		node.rotation = float(entry["base_rotation"]) + angle
		node.scale = Vector2(
			base_scale.x * (1.0 - breath * 0.5),
			base_scale.y * (1.0 + breath),
		)

func get_part_count() -> int:
	return _parts.size()

func get_part_state(node: Node2D) -> Dictionary:
	for entry in _parts:
		if entry.get("node", null) == node:
			return {
				"angle": float(entry["angle"]),
				"angular_vel": float(entry["angular_vel"]),
				"phase": float(entry["phase"]),
			}
	return {}

func _restore_all() -> void:
	for entry in _parts:
		var raw_node = entry.get("node", null)
		if raw_node != null and is_instance_valid(raw_node):
			var node: Node2D = raw_node as Node2D
			node.rotation = float(entry.get("base_rotation", 0.0))
			node.scale = entry.get("base_scale", Vector2.ONE)

func _exit_tree() -> void:
	_restore_all()
