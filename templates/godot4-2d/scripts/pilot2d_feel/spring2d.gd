class_name Pilot2DSpring2D
extends RefCounted

## Damped harmonic spring primitive for juicy, deterministic 2D UI & prop motion.

var position: Vector2 = Vector2.ZERO
var velocity: Vector2 = Vector2.ZERO
var target: Vector2 = Vector2.ZERO
var stiffness: float = 220.0
var damping: float = 22.0

func _init(
	initial_position: Vector2 = Vector2.ZERO,
	spring_stiffness: float = 220.0,
	spring_damping: float = 22.0
) -> void:
	position = initial_position
	target = initial_position
	stiffness = spring_stiffness
	damping = spring_damping

func impulse(delta_velocity: Vector2) -> void:
	velocity += delta_velocity

func snap(new_position: Vector2) -> void:
	position = new_position
	target = new_position
	velocity = Vector2.ZERO

func step(dt: float) -> Vector2:
	var clamped_dt := clampf(dt, 0.0, 0.05)
	var accel := (target - position) * stiffness - velocity * damping
	velocity += accel * clamped_dt
	position += velocity * clamped_dt
	return position
