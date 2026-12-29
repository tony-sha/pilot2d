shader_type canvas_item;

// Radial wave transition shader driven by progress (0.0 -> 1.0).

// Avoid mipmapped screen sampling to prevent Metal Forward+ mipmap copy spikes on stacked post-process shaders.
uniform sampler2D screen_tex : hint_screen_texture, filter_linear;
uniform float progress : hint_range(0.0, 1.0) = 0.0;
uniform vec2 center = vec2(0.5, 0.5);
uniform float ring_width : hint_range(0.01, 0.35) = 0.08;
uniform float distortion : hint_range(0.0, 0.1) = 0.024;
uniform vec4 tint_color : source_color = vec4(0.92, 0.90, 0.85, 1.0);

void fragment() {
	if (progress <= 0.001 || progress >= 0.999) {
		COLOR = texture(screen_tex, SCREEN_UV);
	} else {
		vec2 delta = SCREEN_UV - center;
		float dist = length(delta);
		float radius = progress * 1.45;
		float wave = 1.0 - smoothstep(0.0, ring_width, abs(dist - radius));
		vec2 dir = dist > 0.0001 ? (delta / dist) : vec2(0.0);
		float ripple = sin((dist - radius) * 52.0) * distortion * wave * (1.0 - progress * 0.4);
		vec2 warped_uv = clamp(SCREEN_UV + dir * ripple, vec2(0.0), vec2(1.0));
		vec4 col = texture(screen_tex, warped_uv);
		col.rgb = mix(col.rgb, tint_color.rgb, wave * 0.45 * (1.0 - progress * 0.3));
		COLOR = col;
	}
}
