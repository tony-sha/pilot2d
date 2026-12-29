import fs from 'node:fs';
import path from 'node:path';
import {
  ensureDir,
  Pilot2DError,
  resolveContainedPath,
  sanitizeFileStem,
  writeFileContained,
} from '../security/safe-io.mjs';
import { createImage, decodePng, encodePng } from './png.mjs';
import { buildResPath, formatAtlasTextureTres } from './godot-resources.mjs';

function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * Simple MaxRects packer (Best Short Side Fit) with deterministic placement order.
 */
function tryMaxRectsPack(items, binW, binH) {
  const free = [{ x: 0, y: 0, w: binW, h: binH }];
  const placements = [];

  for (const item of items) {
    let bestScore1 = Infinity;
    let bestScore2 = Infinity;
    let bestRect = null;

    for (const fr of free) {
      if (item.pw <= fr.w && item.ph <= fr.h) {
        const leftoverH = Math.abs(fr.h - item.ph);
        const leftoverW = Math.abs(fr.w - item.pw);
        const shortSide = Math.min(leftoverH, leftoverW);
        const longSide = Math.max(leftoverH, leftoverW);
        if (shortSide < bestScore1 || (shortSide === bestScore1 && longSide < bestScore2)) {
          bestScore1 = shortSide;
          bestScore2 = longSide;
          bestRect = { x: fr.x, y: fr.y, w: item.pw, h: item.ph };
        }
      }
    }

    if (!bestRect) return null;
    placements.push({ item, ...bestRect });

    // Split intersecting free rectangles
    const nextFree = [];
    for (const fr of free) {
      const intersects =
        bestRect.x < fr.x + fr.w &&
        bestRect.x + bestRect.w > fr.x &&
        bestRect.y < fr.y + fr.h &&
        bestRect.y + bestRect.h > fr.y;
      if (!intersects) {
        nextFree.push(fr);
        continue;
      }
      if (bestRect.x > fr.x) {
        nextFree.push({ x: fr.x, y: fr.y, w: bestRect.x - fr.x, h: fr.h });
      }
      if (bestRect.x + bestRect.w < fr.x + fr.w) {
        nextFree.push({
          x: bestRect.x + bestRect.w,
          y: fr.y,
          w: fr.x + fr.w - (bestRect.x + bestRect.w),
          h: fr.h,
        });
      }
      if (bestRect.y > fr.y) {
        nextFree.push({ x: fr.x, y: fr.y, w: fr.w, h: bestRect.y - fr.y });
      }
      if (bestRect.y + bestRect.h < fr.y + fr.h) {
        nextFree.push({
          x: fr.x,
          y: bestRect.y + bestRect.h,
          w: fr.w,
          h: fr.y + fr.h - (bestRect.y + bestRect.h),
        });
      }
    }

    // Prune fully contained free rects
    free.length = 0;
    for (let i = 0; i < nextFree.length; i += 1) {
      const a = nextFree[i];
      let contained = false;
      for (let j = 0; j < nextFree.length; j += 1) {
        if (i === j) continue;
        const b = nextFree[j];
        if (a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h) {
          contained = true;
          break;
        }
      }
      if (!contained) free.push(a);
    }
  }

  return placements;
}

/**
 * Copy a sprite into an atlas image with `extrude` border pixel clamping.
 */
function blitWithExtrude(atlas, sprite, dstX, dstY, extrude) {
  const sw = sprite.width;
  const sh = sprite.height;
  for (let ey = -extrude; ey < sh + extrude; ey += 1) {
    const sy = ey < 0 ? 0 : ey >= sh ? sh - 1 : ey;
    const ay = dstY + ey;
    if (ay < 0 || ay >= atlas.height) continue;
    for (let ex = -extrude; ex < sw + extrude; ex += 1) {
      const sx = ex < 0 ? 0 : ex >= sw ? sw - 1 : ex;
      const ax = dstX + ex;
      if (ax < 0 || ax >= atlas.width) continue;
      const si = (sy * sw + sx) * 4;
      const di = (ay * atlas.width + ax) * 4;
      atlas.data[di] = sprite.data[si];
      atlas.data[di + 1] = sprite.data[si + 1];
      atlas.data[di + 2] = sprite.data[si + 2];
      atlas.data[di + 3] = sprite.data[si + 3];
    }
  }
}

/**
 * Pack all diffuse PNG sprites in `inputDir` (auto-pairing matching `*_n.png` normal maps)
 * into paired `atlas.png` + `atlas_n.png` sharing identical non-overlapping UV rects.
 */
export function buildPairedAtlas({
  inputDir,
  outDir,
  extrude = 2,
  format = 'godot',
  resRoot = 'res://assets/atlas',
  padding = 0,
}) {
  if (!fs.existsSync(inputDir) || !fs.statSync(inputDir).isDirectory()) {
    throw new Pilot2DError(`Atlas input directory not found: "${inputDir}"`, 2, 'ENOENT');
  }
  const ex = Math.max(0, Math.min(16, Math.floor(extrude)));
  const pad = Math.max(0, Math.min(16, Math.floor(padding)));
  const margin = ex + pad;

  const entries = fs.readdirSync(inputDir).sort();
  const diffuseFiles = entries.filter(
    (name) =>
      name.toLowerCase().endsWith('.png') &&
      !name.toLowerCase().endsWith('_n.png') &&
      name !== 'atlas.png' &&
      name !== 'atlas_n.png',
  );
  if (diffuseFiles.length === 0) {
    throw new Pilot2DError(`No diffuse PNG sprites found in "${inputDir}"`, 2, 'NO_SPRITES');
  }

  const sprites = diffuseFiles.map((file) => {
    const stem = path.basename(file, path.extname(file));
    const diffusePath = resolveContainedPath(inputDir, file, { mustExist: true });
    const diffuse = decodePng(fs.readFileSync(diffusePath));
    const normalFile = `${stem}_n.png`;
    let normal = null;
    let hasSourceNormal = false;
    let normalExists = false;
    try {
      fs.lstatSync(path.join(inputDir, normalFile));
      normalExists = true;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw new Pilot2DError(`Cannot inspect normal map "${normalFile}": ${err.message}`, 2, 'SYMLINK_ESCAPE');
      }
    }
    if (normalExists) {
      const normalPath = resolveContainedPath(inputDir, normalFile, { mustExist: true });
      const dec = decodePng(fs.readFileSync(normalPath));
      if (dec.width !== diffuse.width || dec.height !== diffuse.height) {
        throw new Pilot2DError(
          `Normal map "${normalFile}" dimensions (${dec.width}x${dec.height}) do not match diffuse "${file}" (${diffuse.width}x${diffuse.height})`,
          2,
          'NORMAL_SIZE_MISMATCH',
        );
      }
      normal = dec;
      hasSourceNormal = true;
    } else {
      // Flat neutral tangent-space normal fallback so paired atlas stays valid
      normal = createImage(diffuse.width, diffuse.height, [128, 128, 255, 255]);
    }
    return {
      id: sanitizeFileStem(stem),
      file,
      hasSourceNormal,
      diffuse,
      normal,
      w: diffuse.width,
      h: diffuse.height,
      pw: diffuse.width + margin * 2,
      ph: diffuse.height + margin * 2,
    };
  });

  // Sort tallest/largest first deterministically for optimal MaxRects packing
  sprites.sort((a, b) => b.ph - a.ph || b.pw - a.pw || a.id.localeCompare(b.id));

  const totalArea = sprites.reduce((acc, s) => acc + s.pw * s.ph, 0);
  const maxItemW = Math.max(...sprites.map((s) => s.pw));
  const maxItemH = Math.max(...sprites.map((s) => s.ph));

  let atlasW = Math.max(nextPow2(maxItemW), nextPow2(Math.ceil(Math.sqrt(totalArea))));
  let atlasH = Math.max(nextPow2(maxItemH), nextPow2(Math.ceil(totalArea / atlasW)));
  let placements = null;

  for (let attempt = 0; attempt < 16; attempt += 1) {
    placements = tryMaxRectsPack(sprites, atlasW, atlasH);
    if (placements) break;
    if (atlasW <= atlasH) atlasW *= 2;
    else atlasH *= 2;
    if (atlasW > 16384 || atlasH > 16384) {
      throw new Pilot2DError('Atlas exceeded 16384x16384 maximum dimensions', 2, 'ATLAS_TOO_LARGE');
    }
  }
  if (!placements) {
    throw new Pilot2DError('Failed to pack sprites into atlas', 2, 'ATLAS_PACK_FAILED');
  }

  // Tightly crop unused bottom/right space to power-of-two? Keep clean PoT dimensions.
  const diffuseAtlas = createImage(atlasW, atlasH, [0, 0, 0, 0]);
  const normalAtlas = createImage(atlasW, atlasH, [128, 128, 255, 255]);

  const frames = [];
  const tresFiles = [];

  ensureDir(outDir);
  for (const p of placements) {
    const innerX = p.x + margin;
    const innerY = p.y + margin;
    blitWithExtrude(diffuseAtlas, p.item.diffuse, innerX, innerY, ex);
    blitWithExtrude(normalAtlas, p.item.normal, innerX, innerY, ex);
    frames.push({
      id: p.item.id,
      file: p.item.file,
      hasSourceNormal: p.item.hasSourceNormal,
      rect: { x: innerX, y: innerY, w: p.item.w, h: p.item.h },
      packedRect: { x: p.x, y: p.y, w: p.item.pw, h: p.item.ph },
      uv: {
        u0: Number((innerX / atlasW).toFixed(6)),
        v0: Number((innerY / atlasH).toFixed(6)),
        u1: Number(((innerX + p.item.w) / atlasW).toFixed(6)),
        v1: Number(((innerY + p.item.h) / atlasH).toFixed(6)),
      },
      extrude: ex,
    });
  }

  // Deterministic frame order by id
  frames.sort((a, b) => a.id.localeCompare(b.id));

  // Pre-validate every output target inside outDir before writing anything
  resolveContainedPath(outDir, 'atlas.png', { mustExist: false, rejectSymlinkLeaf: true });
  resolveContainedPath(outDir, 'atlas_n.png', { mustExist: false, rejectSymlinkLeaf: true });
  resolveContainedPath(outDir, 'atlas-manifest.json', { mustExist: false, rejectSymlinkLeaf: true });
  if (format === 'godot') {
    for (const f of frames) {
      resolveContainedPath(outDir, `${f.id}.tres`, { mustExist: false, rejectSymlinkLeaf: true });
    }
  }
  writeFileContained(outDir, 'atlas.png', encodePng(diffuseAtlas));
  writeFileContained(outDir, 'atlas_n.png', encodePng(normalAtlas));

  if (format === 'godot') {
    const atlasRes = buildResPath(resRoot, 'atlas.png');
    for (const f of frames) {
      const tresName = `${f.id}.tres`;
      const tresContent = formatAtlasTextureTres({
        atlasResPath: atlasRes,
        x: f.rect.x,
        y: f.rect.y,
        w: f.rect.w,
        h: f.rect.h,
      });
      writeFileContained(outDir, tresName, tresContent, 'utf8');
      tresFiles.push(tresName);
    }
  }

  const usedArea = sprites.reduce((acc, s) => acc + s.pw * s.ph, 0);
  const manifest = {
    schema: 'pilot2d://schemas/atlas-manifest/v1',
    format,
    width: atlasW,
    height: atlasH,
    extrude: ex,
    occupancy: Number((usedArea / (atlasW * atlasH)).toFixed(4)),
    textures: {
      diffuse: 'atlas.png',
      normal: 'atlas_n.png',
    },
    frames,
    ...(format === 'godot' ? { tresFiles } : {}),
  };

  writeFileContained(outDir, 'atlas-manifest.json', JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifest;
}
