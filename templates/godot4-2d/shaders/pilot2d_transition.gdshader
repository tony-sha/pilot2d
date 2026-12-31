shader_type canvas_item;

// Pure procedural full-screen cinematic transitions (0 hint_screen_texture passes, 0 texture taps).
// Modes: 0 = fade, 1 = iris, 2 = cinema_wipe, 3 = ink_dissolve.

uniform int transition_mode : hint_range(0, 3) = 1;
uniform float progress : hint_range(0.0, 1.0) = 0.0;
uniform vec4 transition_color : source_color = vec4(0.04, 0.04, 0.06, 1.0);
uniform vec4 ink_edge_color : source_color = vec4(0.86, 0.62, 0.28, 1.0);
uniform vec2 center_uv = vec2(0.5, 0.5);
uniform float aspect_ratio : hint_range(0.25, 4.0) = 1.7777;
uniform float edge_softness : hint_range(0.005, 0.25) = 0.045;
uniform float wipe_angle : hint_range(-3.14159, 3.14159) = 0.22;
uniform float ink_scale : hint_range(2.0, 40.0) = 14.0;
uniform float ink_edge_width : hint_range(0.0, 0.12) = 0.035;

float hash21(vec2 p) {
	vec2 q = fract(p * vec2(123.34, 456.21));
	q += dot(q, q + 45.32);
	return fract(q.x * q.y);
}

float value_noise(vec2 p) {
	vec2 i = floor(p);
	vec2 f = fract(p);
	vec2 u = f * f * (3.0 - 2.0 * f);
	float a = hash21(i);
	float b = hash21(i + vec2(1.0, 0.0));
	float c = hash21(i + vec2(0.0, 1.0));
	float d = hash21(i + vec2(1.0, 1.0));
	return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm2(vec2 p) {
	float v = 0.0;
	v += value_noise(p) * 0.62;
	v += value_noise(p * 2.13 + vec2(3.7, 7.1)) * 0.38;
	return v;
}

void fragment() {
	float p = clamp(progress, 0.0, 1.0);
	float soft = max(edge_softness, 0.005);
	float mask = 0.0;
	float edge_glow = 0.0;

	if (transition_mode == 0) {
		// Smooth cinematic fade
		mask = smoothstep(0.0, 1.0, p);
	} else if (transition_mode == 1) {
		// Aspect-corrected radial iris wipe (0 = clear, 1 = fully closed)
		if (p <= 0.0) {
			mask = 0.0;
		} else if (p >= 1.0) {
			mask = 1.0;
		} else {
			vec2 d = UV - center_uv;
			d.x *= aspect_ratio;
			float max_r = length(vec2(aspect_ratio * 0.5, 0.5)) * 1.18 + soft;
			float radius = mix(max_r, -soft, p);
			float dist = length(d);
			mask = smoothstep(radius - soft, radius + soft, dist);
		}
	} else if (transition_mode == 2) {
		// Angled cinema bar wipe
		vec2 dir = vec2(cos(wipe_angle), sin(wipe_angle));
		float proj = dot(UV - vec2(0.5), dir) + 0.5;
		float cutoff = mix(-soft - 0.12, 1.12 + soft, p);
		mask = 1.0 - smoothstep(cutoff - soft, cutoff + soft, proj);
	} else {
		// Organic ink dissolve with warm gilt dry-brush rim
		vec2 n_uv = vec2(UV.x * aspect_ratio, UV.y) * ink_scale;
		float n = fbm2(n_uv);
		float thresh = mix(-0.12, 1.12, p);
		mask = 1.0 - smoothstep(thresh - soft, thresh + soft, n);
		if (ink_edge_width > 0.001 && p > 0.01 && p < 0.99) {
			float rim_a = smoothstep(thresh - ink_edge_width, thresh, n);
			float rim_b = 1.0 - smoothstep(thresh, thresh + ink_edge_width, n);
			edge_glow = rim_a * rim_b * 4.0;
		}
	}

	vec3 col = mix(transition_color.rgb, ink_edge_color.rgb, clamp(edge_glow * 0.72, 0.0, 0.85));
	COLOR = vec4(col, clamp(mask, 0.0, 1.0) * transition_color.a);
}
