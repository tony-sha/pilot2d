class_name Pilot2DFunnel
extends Node

## Opt-in, zero-PII anonymous funnel telemetry helper for Godot 4 Web & Desktop builds.
## Disabled for network reporting by default (endpoint_url == "").
## Automatically skips all storage and network reporting during Pilot2DRunner verify runs.

const EVENT_SESSION_START := "session_start"
const EVENT_STAGE_ENTER := "stage_enter"
const EVENT_MILESTONE_REACHED := "milestone_reached"
const EVENT_ATTEMPT_SUBMITTED := "attempt_submitted"
const EVENT_ENDING_REACHED := "ending_reached"

const MAX_BUFFER_SIZE := 200
const LOCAL_STORAGE_KEY := "pilot2d_funnel_events_v1"

const PII_BLOCKED_KEYS := [
	"email",
	"phone",
	"ip",
	"username",
	"user_path",
	"password",
	"token",
	"secret",
	"address",
]

@export var endpoint_url: String = ""
@export var app_version: String = "1.0.0"
@export var enable_web_storage_debug: bool = true

var _session_id: String = ""
var _events: Array[Dictionary] = []

func _init() -> void:
	_session_id = _generate_ephemeral_session_id()

func get_session_id() -> String:
	return _session_id

func get_event_count() -> int:
	return _events.size()

func dump_events_json() -> String:
	return JSON.stringify(_events)

func clear_events() -> void:
	_events.clear()
	if _is_verify_mode():
		return
	if OS.has_feature("web") and enable_web_storage_debug:
		var storage = JavaScriptBridge.get_interface("localStorage")
		if storage != null:
			storage.removeItem(LOCAL_STORAGE_KEY)

func is_valid_https_endpoint(url: String) -> bool:
	var trimmed := url.strip_edges()
	if trimmed.is_empty() or trimmed.length() > 512:
		return false
	if not trimmed.begins_with("https://"):
		return false
	if trimmed.contains("@") or trimmed.contains(" ") or trimmed.contains("\t") or trimmed.contains("\n") or trimmed.contains("\r"):
		return false
	var rest := trimmed.substr(8)
	var slash_idx := rest.find("/")
	var host := rest if slash_idx == -1 else rest.substr(0, slash_idx)
	return not host.is_empty() and host.contains(".")

func track_event(event_name: String, props: Dictionary = {}) -> bool:
	if _is_verify_mode():
		return false
	var clean_name := event_name.strip_edges().to_lower()
	if clean_name.is_empty() or clean_name.length() > 64:
		return false
	if _session_id.is_empty():
		_session_id = _generate_ephemeral_session_id()

	var clean_props := _scrub_props(props)
	var entry := {
		"event": clean_name,
		"session_id": _session_id,
		"ts_ms": Time.get_ticks_msec(),
		"app_version": app_version,
		"props": clean_props,
	}

	_events.append(entry)
	while _events.size() > MAX_BUFFER_SIZE:
		_events.pop_front()

	var safe_endpoint := endpoint_url.strip_edges()
	if safe_endpoint.is_empty():
		if OS.has_feature("web") and enable_web_storage_debug:
			var storage = JavaScriptBridge.get_interface("localStorage")
			if storage != null:
				storage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(_events))
		return true

	if is_valid_https_endpoint(safe_endpoint) and OS.has_feature("web"):
		var navigator_obj = JavaScriptBridge.get_interface("navigator")
		if navigator_obj != null:
			var payload_json := JSON.stringify(entry)
			var blob_opts := JavaScriptBridge.create_object("Object")
			blob_opts["type"] = "application/json"
			var blob_parts := JavaScriptBridge.create_object("Array")
			blob_parts.push(payload_json)
			var blob = JavaScriptBridge.create_object("Blob", blob_parts, blob_opts)
			navigator_obj.sendBeacon(safe_endpoint, blob)
	return true

func _is_verify_mode() -> bool:
	if is_inside_tree():
		var runner := get_node_or_null("/root/Pilot2DRunner")
		if runner != null and runner.has_method("is_verify_mode"):
			if bool(runner.call("is_verify_mode")):
				return true
	for raw_arg in OS.get_cmdline_user_args():
		var arg := str(raw_arg)
		if arg.begins_with("--pilot2d-session="):
			return true
	return false

func _scrub_props(raw_props: Dictionary) -> Dictionary:
	var out: Dictionary = {}
	for raw_key in raw_props.keys():
		var key := str(raw_key).strip_edges().to_lower()
		if key.is_empty() or _is_pii_key(key):
			continue
		var val = raw_props[raw_key]
		if typeof(val) == TYPE_STRING:
			var s := str(val)
			if _contains_host_path(s):
				continue
			out[key] = s.substr(0, 128)
		elif typeof(val) == TYPE_INT or typeof(val) == TYPE_FLOAT or typeof(val) == TYPE_BOOL:
			out[key] = val
	return out

func _is_pii_key(key: String) -> bool:
	if key == "ip" or key.begins_with("ip_") or key.ends_with("_ip"):
		return true
	for blocked in PII_BLOCKED_KEYS:
		if blocked == "ip":
			continue
		if key == blocked or key.contains(blocked):
			return true
	return false

func _contains_host_path(text: String) -> bool:
	var lower := text.to_lower()
	return (
		lower.contains("/" + "users/")
		or lower.contains("/" + "home/")
		or lower.contains("/" + "var/folders/")
		or lower.contains(":" + "\\")
	)

func _generate_ephemeral_session_id() -> String:
	var rng := RandomNumberGenerator.new()
	rng.randomize()
	var parts: Array[String] = []
	for _i in range(4):
		parts.append("%08x" % rng.randi())
	return "".join(parts)
