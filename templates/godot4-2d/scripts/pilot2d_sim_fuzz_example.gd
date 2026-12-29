extends SceneTree

## Example headless Monte Carlo simulation fuzzer for `pilot2d sim-fuzz`.
## Run via:
##   pilot2d sim-fuzz --project <dir> --script res://scripts/pilot2d_sim_fuzz_example.gd --runs 500 --require-outcome victory=10

func _init() -> void:
	var seed_start := 1
	var seed_count := 1
	var out_path := ""

	for raw_arg in OS.get_cmdline_user_args():
		var arg := str(raw_arg)
		if arg.begins_with("--pilot2d-seed-start="):
			seed_start = arg.substr(21).to_int()
		elif arg.begins_with("--pilot2d-seed-count="):
			seed_count = arg.substr(21).to_int()
		elif arg.begins_with("--pilot2d-fuzz-out="):
			out_path = arg.substr(19)

	if out_path.is_empty():
		printerr("ERROR: Missing --pilot2d-fuzz-out=<path>")
		quit(2)
		return

	var runs: Array = []
	for offset in range(maxi(0, seed_count)):
		var seed_val := seed_start + offset
		runs.append(_simulate_one(seed_val))

	var payload := { "runs": runs }
	var f := FileAccess.open(out_path, FileAccess.WRITE)
	if f == null:
		printerr("ERROR: Failed to open fuzz output: " + out_path)
		quit(2)
		return
	f.store_string(JSON.stringify(payload))
	f.close()
	quit(0)

func _simulate_one(seed_val: int) -> Dictionary:
	var t0 := Time.get_ticks_usec()
	var rng := RandomNumberGenerator.new()
	rng.seed = seed_val

	var progress := 0
	var hp := 100
	var max_steps := 120
	var steps := 0
	var outcomes: Array = []
	var softlock := false

	while steps < max_steps:
		steps += 1
		var roll := rng.randi_range(0, 99)
		if roll < 52:
			progress += rng.randi_range(2, 6)
		elif roll < 82:
			hp -= rng.randi_range(4, 14)
		else:
			progress += 1

		if progress >= 100:
			outcomes.append("victory")
			break
		if hp <= 0:
			outcomes.append("defeat")
			break

	if outcomes.is_empty():
		outcomes.append("timeout")

	var duration_ms := float(Time.get_ticks_usec() - t0) / 1000.0
	return {
		"seed": seed_val,
		"ok": not softlock,
		"softlock": softlock,
		"runtimeErrors": 0,
		"outcomes": outcomes,
		"steps": steps,
		"durationMs": snappedf(duration_ms, 0.01),
	}
