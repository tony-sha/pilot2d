shader_type canvas_item;

// Art-directed directional rim light + native PointLight2D normal-map consumption + dual-channel focus highlight.
// Strictly directional lit-side rim ONLY (dot(N, L) > 0). Zero omnidirectional sticker halos.
// Zero hint_screen_texture passes; 6 total texture taps (<= 16), 100% WebGL2 Compatibility safe.

uniform bool use_normal_map = false;
uniform sampler2D normal_map : hint_normal, filter_linear;

uniform vec4 tint_color : source_color = vec4(1.0, 1.0, 1.0, 1.0);
uniform vec4 rim_color : source_color = vec4(1.0, 0.84, 0.54, 1.0);
uniform float rim_strength : hint_range(0.0, 2.0) = 0.72;
uniform float rim_width_px : hint_range(1.0, 6.0) = 2.4;
uniform float rim_power : hint_range(1.5, 6.0) = 2.6;
// Godot 2D +Y down: (-0.78, -0.62) = top-left key light
uniform vec2 light_dir = vec2(-0.78, -0.62);

// Warm/cool hemisphere ambient bounce
uniform vec4 ambient_top_color : source_color = vec4(1.0, 0.92, 0.78, 1.0);
uniform vec4 ambient_bottom_color : source_color = vec4(0.36, 0.44, 0.60, 1.0);
uniform float ambient_strength : hint_range(0.0, 0.5) = 0.14;

// Ground-contact darkening near bottom UV so characters feel grounded
uniform float contact_shadow_strength : hint_range(0.0, 0.65) = 0.24;
uniform float contact_shadow_height : hint_range(0.05, 0.45) = 0.20;

// Hit flash (impact juice)
uniform float flash_amount : hint_range(0.0, 1.0) = 0.0;
uniform vec4 flash_color : source_color = vec4(1.0, 0.95, 0.82, 1.0);

// Dual-channel interactive focus highlight (bright + dark background safe, no raw blend_add washout)
uniform float focus_amount : hint_range(0.0, 1.0) = 0.0;
uniform vec4 focus_color : source_color = vec4(0.95, 0.78, 0.42, 1.0);
uniform float focus_lift : hint_range(0.0, 0.35) = 0.14;

// Native PointLight2D normal-map wrap and specular control
uniform float light_wrap : hint_range(0.0, 0.6) = 0.18;
uniform float light_spec_strength : hint_range(0.0, 0.8) = 0.22;
uniform float light_spec_shininess : hint_range(4.0, 48.0) = 16.0;

varying vec4 v_modulate;

void vertex() {
	// Capture pure node/vertex modulate before fragment() pre-multiplies texture(TEXTURE, UV) into COLOR.
	v_modulate = COLOR;
}

void fragment() {
	vec4 tex = texture(TEXTURE, UV);
	float a = tex.a;

	// Compute smooth directional edge from 4 alpha neighbor taps (1 + 1 + 4 = 6 total taps)
	vec2 px = TEXTURE_PIXEL_SIZE * rim_width_px;
	float a_l = texture(TEXTURE, UV - vec2(px.x, 0.0)).a;
	float a_r = texture(TEXTURE, UV + vec2(px.x, 0.0)).a;
	float a_u = texture(TEXTURE, UV - vec2(0.0, px.y)).a;
	float a_d = texture(TEXTURE, UV + vec2(0.0, px.y)).a;

	float min_neighbor = min(min(a_l, a_r), min(a_u, a_d));
	float sil_edge = clamp((a - min_neighbor) * 1.15, 0.0, 1.0);

	// Outward-facing 2D silhouette normal (image UV +Y is down, Godot 2D LIGHT_DIRECTION +Y is down)
	vec2 grad_alpha = vec2(a_l - a_r, a_u - a_d);
	vec2 sil_n = length(grad_alpha) > 0.001 ? normalize(grad_alpha) : vec2(0.0, 0.0);

	vec2 dir_n = sil_n;
	if (use_normal_map) {
		vec3 nm = texture(normal_map, UV).rgb * 2.0 - 1.0;
		// Convert OpenGL +Y up normal map into Godot 4 2D +Y down space
		vec3 nm_godot = normalize(vec3(nm.x, -nm.y, max(nm.z, 0.25)));
		NORMAL = nm_godot;
		vec2 nm_xy = nm_godot.xy;
		if (length(nm_xy) > 0.05) {
			dir_n = normalize(mix(sil_n, normalize(nm_xy), 0.7));
		}
	}

	// Strictly directional lit-side rim mask: NO omnidirectional halo!
	vec2 l_dir = length(light_dir) > 0.001 ? normalize(light_dir) : vec2(-0.78, -0.62);
	float ndl = max(dot(dir_n, l_dir), 0.0);
	float dir_rim = sil_edge * pow(max(ndl, 0.0), max(rim_power, 1.5)) * rim_strength * a;

	// Subtle hemisphere ambient bounce
	float hemi_t = clamp(1.0 - UV.y, 0.0, 1.0);
	vec3 hemi = mix(ambient_bottom_color.rgb, ambient_top_color.rgb, hemi_t);
	vec3 rgb = tex.rgb * tint_color.rgb;
	rgb = mix(rgb, rgb * hemi + hemi * 0.10, ambient_strength);

	// Subtle bottom ground-contact darkening so sprites sit naturally in the world
	float contact_t = 1.0 - smoothstep(1.0 - max(contact_shadow_height, 0.05), 1.0, UV.y);
	rgb *= mix(1.0 - contact_shadow_strength, 1.0, contact_t);

	// Add strictly directional lit-side rim light
	rgb += rim_color.rgb * dir_rim;

	// Dual-channel focus highlight: crisp warm-gold edge contour + restrained micro-lift
	if (focus_amount > 0.001) {
		float f_edge = smoothstep(0.18, 0.72, sil_edge) * focus_amount;
		rgb = mix(rgb, rgb * (1.0 + focus_lift) + vec3(0.03, 0.025, 0.01) * focus_lift, focus_amount * 0.65);
		rgb = mix(rgb, focus_color.rgb, clamp(f_edge * 0.85, 0.0, 0.92));
	}

	// Crisp hit-flash override (juice impact)
	if (flash_amount > 0.001) {
		rgb = mix(rgb, flash_color.rgb, clamp(flash_amount, 0.0, 1.0));
	}

	rgb *= v_modulate.rgb;
	COLOR = vec4(clamp(rgb, 0.0, 1.0), a * v_modulate.a * tint_color.a);
}

void light() {
	vec3 n = normalize(vec3(NORMAL.x, NORMAL.y, max(NORMAL.z, 0.2)));
	vec3 l = normalize(LIGHT_DIRECTION);
	float raw_ndl = dot(n, l);
	// Soft wrapped diffuse on normal-mapped sprites
	float diffuse = clamp((raw_ndl + light_wrap) / (1.0 + light_wrap), 0.0, 1.0);
	// Directional grazing specular (lit hemisphere only)
	vec3 view_dir = vec3(0.0, 0.0, 1.0);
	vec3 half_vec = normalize(l + view_dir);
	float ndh = max(dot(n, half_vec), 0.0);
	float spec = pow(ndh, max(light_spec_shininess, 4.0)) * light_spec_strength * step(0.0, raw_ndl);

	vec3 light_contrib = LIGHT_COLOR.rgb * LIGHT_ENERGY * (COLOR.rgb * diffuse + vec3(spec) * COLOR.a);
	LIGHT = vec4(light_contrib, LIGHT_COLOR.a * COLOR.a);
}
