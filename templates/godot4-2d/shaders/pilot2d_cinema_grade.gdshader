shader_type canvas_item;

// WebGL2 Compatibility-safe single-pass cinema grading shader.
// Strictly 1 hint_screen_texture sampler and 9 total texture taps (<= 16), zero mip dependencies.

uniform sampler2D screen_tex : hint_screen_texture, filter_linear;

uniform float grade_strength : hint_range(0.0, 1.0) = 1.0;
uniform float exposure : hint_range(0.25, 2.5) = 1.04;
uniform float contrast : hint_range(0.5, 1.8) = 1.08;
uniform float saturation : hint_range(0.0, 2.0) = 1.06;
uniform float filmic_strength : hint_range(0.0, 1.0) = 0.55;

// Warm / cool split toning
uniform vec4 shadow_tint : source_color = vec4(0.08, 0.11, 0.18, 1.0);
uniform vec4 highlight_tint : source_color = vec4(1.0, 0.88, 0.68, 1.0);
uniform float shadow_tint_strength : hint_range(0.0, 0.6) = 0.22;
uniform float highlight_tint_strength : hint_range(0.0, 0.6) = 0.16;
uniform float split_balance : hint_range(0.1, 0.9) = 0.48;

// Soft mip-free 8-neighbor pseudo-bloom (restrained highlight-safe defaults)
uniform float bloom_strength : hint_range(0.0, 0.8) = 0.14;
uniform float bloom_threshold : hint_range(0.5, 1.5) = 0.88;
uniform float bloom_soft_knee : hint_range(0.01, 0.4) = 0.12;
uniform float bloom_radius_px : hint_range(0.5, 8.0) = 2.8;
uniform float highlight_shoulder : hint_range(0.0, 0.8) = 0.28;

// Optional diagonal volumetric light shaft (pure math, 0 extra taps)
uniform float shaft_strength : hint_range(0.0, 0.8) = 0.14;
uniform vec4 shaft_color : source_color = vec4(1.0, 0.86, 0.62, 1.0);
uniform float shaft_position : hint_range(-0.5, 1.5) = 0.28;
uniform float shaft_width : hint_range(0.05, 1.0) = 0.24;
uniform float shaft_angle : hint_range(-1.2, 1.2) = 0.45;
uniform float shaft_softness : hint_range(0.02, 0.8) = 0.22;

// Radial vignette & organic film grain
uniform float vignette_strength : hint_range(0.0, 1.0) = 0.36;
uniform float vignette_softness : hint_range(0.1, 1.0) = 0.56;
uniform vec4 vignette_color : source_color = vec4(0.03, 0.03, 0.05, 1.0);
uniform float grain_strength : hint_range(0.0, 0.12) = 0.018;
uniform float grain_speed : hint_range(0.0, 30.0) = 12.0;

// Eye-safe exposure flash (driven by Pilot2DJuiceDirector2D.flash_exposure)
uniform float flash_amount : hint_range(0.0, 0.9) = 0.0;
uniform vec4 flash_tint : source_color = vec4(1.0, 0.96, 0.88, 1.0);

// Dual-channel focus spotlight dim (bright + dark background safe, no additive washout)
uniform float focus_strength : hint_range(0.0, 0.85) = 0.0;
uniform vec2 focus_uv = vec2(0.5, 0.5);
uniform float focus_radius : hint_range(0.05, 1.0) = 0.26;
uniform float focus_softness : hint_range(0.02, 0.8) = 0.22;
uniform vec4 focus_dim_color : source_color = vec4(0.06, 0.05, 0.08, 1.0);

float hash21(vec2 p) {
	vec2 q = fract(p * vec2(127.1, 311.7));
	q += dot(q, q + 34.23);
	return fract(q.x * q.y);
}

vec3 soft_bloom_contribution(vec3 c) {
	float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
	float knee = max(bloom_soft_knee, 0.01);
	float soft = clamp(luma - bloom_threshold + knee, 0.0, 2.0 * knee);
	soft = (soft * soft) / (4.0 * knee + 0.0001);
	float contrib = max(soft, luma - bloom_threshold);
	return c * clamp(contrib / max(luma, 0.0001), 0.0, 1.0);
}

vec3 filmic_aces_approx(vec3 x) {
	// Smooth Reinhard highlight rolloff first so painted moon craters & lanterns never clip white
	vec3 soft = x / (vec3(1.0) + max(x, vec3(0.0)) * highlight_shoulder);
	float a = 2.51;
	float b = 0.03;
	float c = 2.43;
	float d = 0.59;
	float e = 0.14;
	return clamp((soft * (a * soft + b)) / (soft * (c * soft + d) + e), 0.0, 0.96);
}

void fragment() {
	vec4 src = texture(screen_tex, SCREEN_UV);
	vec3 col = src.rgb;

	// 8-tap mip-free soft pseudo-bloom ring (total texture taps = 9)
	if (bloom_strength > 0.001) {
		vec2 px = SCREEN_PIXEL_SIZE * bloom_radius_px;
		vec2 diag = px * 0.7071;
		vec3 glow = vec3(0.0);
		glow += soft_bloom_contribution(texture(screen_tex, clamp(SCREEN_UV + vec2(px.x, 0.0), vec2(0.001), vec2(0.999))).rgb) * 0.14;
		glow += soft_bloom_contribution(texture(screen_tex, clamp(SCREEN_UV - vec2(px.x, 0.0), vec2(0.001), vec2(0.999))).rgb) * 0.14;
		glow += soft_bloom_contribution(texture(screen_tex, clamp(SCREEN_UV + vec2(0.0, px.y), vec2(0.001), vec2(0.999))).rgb) * 0.14;
		glow += soft_bloom_contribution(texture(screen_tex, clamp(SCREEN_UV - vec2(0.0, px.y), vec2(0.001), vec2(0.999))).rgb) * 0.14;
		glow += soft_bloom_contribution(texture(screen_tex, clamp(SCREEN_UV + diag, vec2(0.001), vec2(0.999))).rgb) * 0.11;
		glow += soft_bloom_contribution(texture(screen_tex, clamp(SCREEN_UV - diag, vec2(0.001), vec2(0.999))).rgb) * 0.11;
		glow += soft_bloom_contribution(texture(screen_tex, clamp(SCREEN_UV + vec2(diag.x, -diag.y), vec2(0.001), vec2(0.999))).rgb) * 0.11;
		glow += soft_bloom_contribution(texture(screen_tex, clamp(SCREEN_UV + vec2(-diag.x, diag.y), vec2(0.001), vec2(0.999))).rgb) * 0.11;
		col += glow * bloom_strength;
	}

	// Exposure + Filmic ACES toe/shoulder blend
	vec3 exposed = max(col * exposure, vec3(0.0));
	vec3 graded = mix(clamp(exposed, 0.0, 1.0), filmic_aces_approx(exposed), filmic_strength);

	// Contrast & saturation
	graded = clamp((graded - 0.5) * contrast + 0.5, 0.0, 1.0);
	float luma = dot(graded, vec3(0.2126, 0.7152, 0.0722));
	graded = clamp(mix(vec3(luma), graded, saturation), 0.0, 1.0);

	// Warm / cool split toning
	float sh_w = (1.0 - smoothstep(0.0, max(split_balance, 0.05), luma)) * shadow_tint_strength;
	float hi_w = smoothstep(split_balance, 1.0, luma) * highlight_tint_strength;
	graded = mix(graded, graded * shadow_tint.rgb + shadow_tint.rgb * 0.25, sh_w);
	graded = mix(graded, mix(graded, highlight_tint.rgb, 0.55) + highlight_tint.rgb * 0.06, hi_w);

	// Optional diagonal volumetric light shaft (zero extra texture taps)
	if (shaft_strength > 0.001) {
		float proj = (SCREEN_UV.x - shaft_position) * cos(shaft_angle) + (SCREEN_UV.y - 0.15) * sin(shaft_angle);
		float band = 1.0 - smoothstep(shaft_width * 0.5, shaft_width * 0.5 + shaft_softness, abs(proj));
		float falloff = clamp(1.15 - SCREEN_UV.y * 0.85, 0.0, 1.0);
		float shimmer = 0.92 + 0.08 * sin(proj * 18.0 + TIME * 0.55);
		graded += shaft_color.rgb * (band * falloff * shimmer * shaft_strength);
	}

	// Dual-channel peripheral focus dimming (preserves readability on bright or dark scenes)
	if (focus_strength > 0.001) {
		float fd = distance(SCREEN_UV, focus_uv);
		float dim_mask = smoothstep(focus_radius, focus_radius + max(focus_softness, 0.02), fd);
		graded = mix(graded, graded * 0.42 + focus_dim_color.rgb * 0.35, dim_mask * focus_strength);
	}

	// Subtle radial vignette
	vec2 vig_vec = (SCREEN_UV - vec2(0.5, 0.5)) * vec2(1.0, 0.92);
	float vig_dist = length(vig_vec);
	float vig_mask = smoothstep(0.32, 0.32 + max(vignette_softness, 0.08), vig_dist) * vignette_strength;
	graded = mix(graded, vignette_color.rgb, clamp(vig_mask, 0.0, 0.92));

	// Organic subtle animated film grain
	if (grain_strength > 0.0005) {
		float frame_seed = floor(TIME * max(grain_speed, 0.0));
		float n = hash21(floor(FRAGCOORD.xy) + vec2(frame_seed * 17.3, frame_seed * 41.7)) - 0.5;
		graded += vec3(n * grain_strength);
	}

	// Eye-safe exposure flash (capped soft ivory blend, never blinding whiteout)
	if (flash_amount > 0.001) {
		float f_w = clamp(flash_amount, 0.0, 0.82);
		vec3 safe_flash_tint = clamp(flash_tint.rgb, vec3(0.0), vec3(1.0));
		graded = mix(graded, safe_flash_tint, f_w * 0.68);
	}

	// Soft highlight-preserving clamp (keeps moon craters & warm shoji paper texture unclipped)
	vec3 final_rgb = mix(src.rgb, min(clamp(graded, 0.0, 1.0), vec3(0.965)), grade_strength);
	COLOR = vec4(final_rgb, src.a);
}
