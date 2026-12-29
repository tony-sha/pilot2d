shader_type canvas_item;

// Generic uniform-driven woodcut/engraving tone mapper with optional dual selective accents.
// Supports circular 360/0 degree wrap-around hue envelopes. Zero hardcoded game palette.

uniform sampler2D screen_tex : hint_screen_texture, filter_linear_mipmap;

uniform vec4 tone_dark : source_color = vec4(0.06, 0.06, 0.07, 1.0);
uniform vec4 tone_mid_dark : source_color = vec4(0.18, 0.18, 0.20, 1.0);
uniform vec4 tone_mid_light : source_color = vec4(0.68, 0.68, 0.66, 1.0);
uniform vec4 tone_light : source_color = vec4(0.92, 0.91, 0.89, 1.0);

uniform float enable_post : hint_range(0.0, 1.0) = 1.0;
uniform float crosshatch_strength : hint_range(0.0, 0.5) = 0.055;
uniform float crosshatch_scale : hint_range(0.02, 0.6) = 0.16;
uniform float grain_strength : hint_range(0.0, 0.25) = 0.018;
uniform float vignette_strength : hint_range(0.0, 1.0) = 0.34;
uniform float desaturate_non_accent : hint_range(0.0, 1.0) = 0.94;
uniform float accent_softness_deg : hint_range(0.0, 20.0) = 6.0;

uniform bool accent1_enabled = false;
uniform float accent1_hue_min : hint_range(0.0, 360.0) = 0.0;
uniform float accent1_hue_max : hint_range(0.0, 360.0) = 0.0;
uniform float accent1_min_sat : hint_range(0.0, 1.0) = 0.22;
uniform float accent1_boost : hint_range(0.5, 2.0) = 1.08;

uniform bool accent2_enabled = false;
uniform float accent2_hue_min : hint_range(0.0, 360.0) = 0.0;
uniform float accent2_hue_max : hint_range(0.0, 360.0) = 0.0;
uniform float accent2_min_sat : hint_range(0.0, 1.0) = 0.22;
uniform float accent2_boost : hint_range(0.5, 2.0) = 1.05;

vec3 rgb_to_hsl(vec3 c) {
	float max_c = max(max(c.r, c.g), c.b);
	float min_c = min(min(c.r, c.g), c.b);
	float delta = max_c - min_c;
	float l = (max_c + min_c) * 0.5;
	float s = 0.0;
	float h = 0.0;
	if (delta > 0.0001) {
		s = delta / (1.0 - abs(2.0 * l - 1.0) + 0.0001);
		if (max_c == c.r) {
			h = mod((c.g - c.b) / delta, 6.0);
		} else if (max_c == c.g) {
			h = (c.b - c.r) / delta + 2.0;
		} else {
			h = (c.r - c.g) / delta + 4.0;
		}
		h *= 60.0;
		if (h < 0.0) {
			h += 360.0;
		}
	}
	return vec3(h, clamp(s, 0.0, 1.0), clamp(l, 0.0, 1.0));
}

float circular_hue_mask(float h, float h_min, float h_max, float softness) {
	float dist = 0.0;
	bool inside = false;
	if (h_min <= h_max) {
		inside = (h >= h_min && h <= h_max);
		if (!inside) {
			float d1 = min(abs(h - h_min), 360.0 - abs(h - h_min));
			float d2 = min(abs(h - h_max), 360.0 - abs(h - h_max));
			dist = min(d1, d2);
		}
	} else {
		// Wrap-around across 360/0 degrees
		inside = (h >= h_min || h <= h_max);
		if (!inside) {
			float d1 = abs(h - h_min);
			float d2 = abs(h - h_max);
			dist = min(d1, d2);
		}
	}
	if (inside) {
		return 1.0;
	}
	if (softness <= 0.001) {
		return 0.0;
	}
	return 1.0 - smoothstep(0.0, softness, dist);
}

vec3 map_neutral_ramp(float luma) {
	float t = clamp(luma, 0.0, 1.0);
	if (t < 0.33) {
		return mix(tone_dark.rgb, tone_mid_dark.rgb, t / 0.33);
	} else if (t < 0.68) {
		return mix(tone_mid_dark.rgb, tone_mid_light.rgb, (t - 0.33) / 0.35);
	}
	return mix(tone_mid_light.rgb, tone_light.rgb, (t - 0.68) / 0.32);
}

float hash21(vec2 p) {
	p = fract(p * vec2(123.34, 456.21));
	p += dot(p, p + 45.32);
	return fract(p.x * p.y);
}

void fragment() {
	vec4 src = texture(screen_tex, SCREEN_UV);
	vec3 hsl = rgb_to_hsl(src.rgb);
	float luma = dot(src.rgb, vec3(0.2126, 0.7152, 0.0722));

	float mask1 = 0.0;
	if (accent1_enabled && hsl.y >= accent1_min_sat) {
		mask1 = circular_hue_mask(hsl.x, accent1_hue_min, accent1_hue_max, accent_softness_deg)
			* smoothstep(accent1_min_sat, min(1.0, accent1_min_sat + 0.14), hsl.y);
	}
	float mask2 = 0.0;
	if (accent2_enabled && hsl.y >= accent2_min_sat) {
		mask2 = circular_hue_mask(hsl.x, accent2_hue_min, accent2_hue_max, accent_softness_deg)
			* smoothstep(accent2_min_sat, min(1.0, accent2_min_sat + 0.14), hsl.y);
	}

	vec3 mapped = map_neutral_ramp(luma);
	vec3 base = mix(src.rgb, mapped, desaturate_non_accent);

	// Procedural engraving crosshatch in darker/mid tones
	vec2 px = FRAGCOORD.xy;
	float diag_a = sin((px.x + px.y) * crosshatch_scale);
	float diag_b = sin((px.x - px.y) * crosshatch_scale);
	float shadow_w = 1.0 - smoothstep(0.15, 0.72, luma);
	float hatch = (diag_a * 0.65 + (1.0 - smoothstep(0.08, 0.42, luma)) * diag_b * 0.35) * shadow_w * crosshatch_strength;

	float grain = (hash21(floor(px * 0.5)) - 0.5) * grain_strength;
	base = clamp(base + vec3(hatch + grain), 0.0, 1.0);

	// Apply selective accents cleanly over neutral engraving base
	vec3 accent_col = src.rgb;
	float a_mask = max(mask1, mask2);
	float boost = mask1 >= mask2 ? accent1_boost : accent2_boost;
	accent_col = clamp(accent_col * boost, 0.0, 1.0);
	vec3 composed = mix(base, accent_col, a_mask);

	// Subtle edge vignette
	float dist = distance(SCREEN_UV, vec2(0.5, 0.5));
	float vig = 1.0 - smoothstep(0.32, 0.90, dist) * vignette_strength;
	composed *= vig;

	COLOR = vec4(mix(src.rgb, clamp(composed, 0.0, 1.0), enable_post), src.a);
}
