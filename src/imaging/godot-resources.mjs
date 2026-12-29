import { Pilot2DError } from '../security/safe-io.mjs';

function sanitizeResPath(resPath) {
  if (typeof resPath !== 'string' || !resPath.startsWith('res://')) {
    throw new Pilot2DError(
      `Godot resource path must start with "res://", got "${resPath}"`,
      2,
      'INVALID_RES_PATH',
    );
  }
  if (
    resPath.includes('..') ||
    resPath.includes('\0') ||
    resPath.includes('\r') ||
    resPath.includes('\n') ||
    resPath.includes('"') ||
    resPath.includes('\\')
  ) {
    throw new Pilot2DError(`Unsafe Godot resource path: "${resPath}"`, 2, 'INVALID_RES_PATH');
  }
  return resPath;
}

/**
 * Normalize a relative file name into a clean Godot `res://` path without host absolute prefixes.
 */
export function buildResPath(resRoot, relFile) {
  const root = (resRoot || 'res://assets').replace(/\/+$/, '');
  const rel = String(relFile).replace(/^\/+/, '');
  return sanitizeResPath(`${root}/${rel}`);
}

/**
 * Deterministic Godot 4 CanvasTexture `.tres` pairing diffuse + normal textures.
 */
export function formatCanvasTextureTres({ diffuseResPath, normalResPath }) {
  const dPath = sanitizeResPath(diffuseResPath);
  const nPath = sanitizeResPath(normalResPath);
  return [
    '[gd_resource type="CanvasTexture" load_steps=3 format=3]',
    '',
    `[ext_resource type="Texture2D" path="${dPath}" id="1_diffuse"]`,
    `[ext_resource type="Texture2D" path="${nPath}" id="2_normal"]`,
    '',
    '[resource]',
    `diffuse_texture = ExtResource("1_diffuse")`,
    `normal_texture = ExtResource("2_normal")`,
    '',
  ].join('\n');
}

/**
 * Deterministic Godot 4 AtlasTexture `.tres` for a single packed frame.
 */
export function formatAtlasTextureTres({ atlasResPath, x, y, w, h }) {
  const aPath = sanitizeResPath(atlasResPath);
  for (const [k, v] of [['x', x], ['y', y], ['w', w], ['h', h]]) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new Pilot2DError(`Invalid AtlasTexture ${k} coordinate: ${v}`, 2, 'INVALID_RES_PATH');
    }
  }
  return [
    '[gd_resource type="AtlasTexture" load_steps=2 format=3]',
    '',
    `[ext_resource type="Texture2D" path="${aPath}" id="1_atlas"]`,
    '',
    '[resource]',
    `atlas = ExtResource("1_atlas")`,
    `region = Rect2(${x}, ${y}, ${w}, ${h})`,
    '',
  ].join('\n');
}
