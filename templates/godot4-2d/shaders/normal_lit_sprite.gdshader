shader_type canvas_item;

// Rim-light and tint control compatible with CanvasTexture normal maps + PointLight2D.

uniform vec4 tint_color : source_color = vec4(1.0, 1.0, 1.0, 1.0);
uniform vec4 rim_color : source_color = vec4(0.95, 0.92, 0.86, 1.0);
uniform float rim_strength : hint_range(0.0, 1.5) = 0.35;
uniform float rim_power : hint_range(0.5, 8.0) = 2.6;
uniform float contrast : hint_range(0.5, 2.0) = 1.08;

void fragment() {
	vec4 tex = texture(TEXTURE, UV);
	vec3 rgb = (tex.rgb - 0.5) * contrast + 0.5;
	rgb = clamp(rgb * tint_color.rgb, 0.0, 1.0);

	// Edge rim approximation via sprite alpha gradient
	vec2 px = TEXTURE_PIXEL_SIZE * 2.0;
	float a_l = texture(TEXTURE, UV - vec2(px.x, 0.0)).a;
	float a_r = texture(TEXTURE, UV + vec2(px.x, 0.0)).a;
	float a_u = texture(TEXTURE, UV - vec2(0.0, px.y)).a;
	float a_d = texture(TEXTURE, UV + vec2(0.0, px.y)).a;
	float edge = clamp(tex.a - min(min(a_l, a_r), min(a_u, a_d)), 0.0, 1.0);
	float rim = pow(edge, 1.0 / max(rim_power, 0.5)) * rim_strength * tex.a;

	COLOR = vec4(clamp(rgb + rim_color.rgb * rim, 0.0, 1.0), tex.a * tint_color.a);
}
