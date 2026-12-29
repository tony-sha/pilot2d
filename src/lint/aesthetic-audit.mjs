import fs from 'node:fs';
import path from 'node:path';
import {
  assertNoNullByte,
  ensureDir,
  Pilot2DError,
  resolveContainedPath,
  writeFileContained,
} from '../security/safe-io.mjs';
import {
  createImage,
  decodePng,
  drawText,
  encodePng,
  fillRect,
  strokeRect,
} from '../imaging/png.mjs';
import { clampByte, rgbToOklab } from '../imaging/color.mjs';
import {
  AESTHETIC_AUDIT_REPORT_SCHEMA_URI,
  validateAestheticAuditReport,
} from '../schema/aesthetic-audit.mjs';

export const AESTHETIC_MAX_FILES = 500;
export const AESTHETIC_MAX_DIM = 4096;
export const AESTHETIC_REPORT_FILE = 'aesthetic-audit-report.json';
export const AESTHETIC_ZOOM_FILE = 'aesthetic-zoom-400.png';

const LIGHT_CONSUMER_RE = /\b(?:Light2D|PointLight2D|DirectionalLight2D)\b|\bvoid\s+light\s*\(/;
const NORMAL_MAP_NAME_RE = /(?:_n|_normal)\.png$/i;
const BG_HINT_RE = /(?:^|\/)(?:bg|backgrounds?|backdrop|parallax|seamless)(?:[-_/]|$)/i;
const SKIP_DIRS = new Set(['.git', '.godot', 'node_modules', '.pilot2d-out', 'dist', 'build']);

/**
 * Strip `//` line comments and `/* ... *\/` block comments from `.gdshader` source
 * using a string-aware state machine.
 */
function stripGdShaderComments(source) {
  let out = '';
  const n = source.length;
  let i = 0;
  let inString = false;
  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : '';
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i = i + 1 < n ? i + 2 : n;
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Strip `# ...` comments from GDScript `.gd` source using a string-aware state machine
 * supporting `'...'`, `"..."`, `'''...'''`, and `"""..."""` strings.
 */
function stripGdScriptComments(source) {
  let out = '';
  const n = source.length;
  let i = 0;
  let quote = '';
  while (i < n) {
    const ch = source[i];
    if (quote) {
      if (quote.length === 3) {
        if (source.startsWith(quote, i)) {
          out += quote;
          i += 3;
          quote = '';
          continue;
        }
        if (ch === '\\' && i + 1 < n) {
          out += ch + source[i + 1];
          i += 2;
          continue;
        }
        out += ch;
        i += 1;
        continue;
      }
      if (ch === '\\' && i + 1 < n) {
        out += ch + source[i + 1];
        i += 2;
        continue;
      }
      out += ch;
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (source.startsWith('"""', i) || source.startsWith("'''", i)) {
      quote = source.slice(i, i + 3);
      out += quote;
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Strip `; ...` and `# ...` comments from `.tscn` scene files outside quoted strings.
 */
function stripTscnComments(source) {
  const lines = source.split('\n');
  const out = [];
  for (const line of lines) {
    let trimmed = '';
    let inStr = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (inStr) {
        trimmed += ch;
        if (ch === '\\' && i + 1 < line.length) {
          trimmed += line[i + 1];
          i += 1;
          continue;
        }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') {
        inStr = true;
        trimmed += ch;
        continue;
      }
      if (ch === ';' || ch === '#') {
        break;
      }
      trimmed += ch;
    }
    out.push(trimmed);
  }
  return out.join('\n');
}

function stripCommentsForLightScan(content, ext) {
  if (ext === '.gdshader') return stripGdShaderComments(content);
  if (ext === '.gd') return stripGdScriptComments(content);
  if (ext === '.tscn') return stripTscnComments(content);
  return content;
}

function toPosixRel(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/');
}

function normalizeSubdirPrefix(rawDir) {
  if (!rawDir) return null;
  let norm = String(rawDir).replaceAll('\\', '/').trim();
  while (norm.startsWith('./')) norm = norm.slice(2);
  norm = norm.replace(/^\/+|\/+$/g, '');
  if (norm === '.') return '';
  return norm || null;
}

function matchesSubdirPrefix(relPath, prefix) {
  if (prefix === null || prefix === undefined) return false;
  if (prefix === '') return true;
  return relPath === prefix || relPath.startsWith(`${prefix}/`);
}

function assertSafeDirOrThrow(targetPath, label) {
  assertNoNullByte(targetPath, label);
  const resolved = path.resolve(targetPath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Pilot2DError(`Directory not found for ${label}`, 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect ${label} (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError(`Path containment violation: refusing symlink for ${label}`, 2, 'SYMLINK_ESCAPE');
  }
  if (!stat.isDirectory()) {
    throw new Pilot2DError(`Expected directory for ${label}`, 2, 'NOT_DIR');
  }
  return resolved;
}

function assertSafeOutDir(outDir) {
  assertNoNullByte(outDir, '--out');
  const resolved = path.resolve(outDir);
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new Pilot2DError('Path containment violation: refusing symlink for --out', 2, 'SYMLINK_ESCAPE');
    }
    if (!stat.isDirectory()) {
      throw new Pilot2DError('Expected directory for --out', 2, 'NOT_DIR');
    }
  } catch (err) {
    if (err instanceof Pilot2DError) throw err;
    if (err?.code !== 'ENOENT') {
      throw new Pilot2DError(`Cannot inspect --out (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
    }
  }
  return resolved;
}

function walkContainedFiles(rootDir, startDir, { maxFiles = AESTHETIC_MAX_FILES, exts = null } = {}) {
  const realRoot = fs.realpathSync(rootDir);
  const results = [];
  const stack = [startDir];

  while (stack.length > 0) {
    const cur = stack.pop();
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.') && SKIP_DIRS.has(ent.name)) continue;
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(cur, ent.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Pilot2DError(
          `Path containment violation: refusing symlink "${ent.name}"`,
          2,
          'SYMLINK_ESCAPE',
        );
      }
      if (stat.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!stat.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (exts && !exts.has(ext)) continue;
      const realFull = fs.realpathSync(full);
      const rel = path.relative(realRoot, realFull);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Pilot2DError(`Path containment violation: "${ent.name}" escapes root`, 2, 'SYMLINK_ESCAPE');
      }
      results.push(realFull);
      if (results.length > maxFiles) {
        throw new Pilot2DError(
          `File count exceeds DoS cap of ${maxFiles} files`,
          2,
          'DOS_LIMIT',
        );
      }
    }
  }
  return results.sort();
}

function lumaOf(r, g, b) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Inspect transparent sprite/cutout for sticker halos and 1-bit aliasing.
 */
function analyzeSpriteImage(image) {
  const { width, height, data } = image;
  let transparentPixels = 0;
  let opaquePixels = 0;
  let semiTransparentEdgePixels = 0;
  let edgeCount = 0;
  let haloCount = 0;
  let worstHaloPt = null;
  let firstEdgePt = null;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const pi = (y * width + x) * 4;
      const a = data[pi + 3];
      if (a === 0) {
        transparentPixels += 1;
        continue;
      }
      if (a === 255) {
        opaquePixels += 1;
      } else {
        semiTransparentEdgePixels += 1;
      }

      let touchesTrans = a < 255;
      if (!touchesTrans) {
        if (x > 0 && data[pi - 1] < 255) touchesTrans = true;
        else if (x + 1 < width && data[pi + 7] < 255) touchesTrans = true;
        else if (y > 0 && data[pi - width * 4 + 3] < 255) touchesTrans = true;
        else if (y + 1 < height && data[pi + width * 4 + 3] < 255) touchesTrans = true;
      }
      if (!touchesTrans) continue;

      edgeCount += 1;
      if (!firstEdgePt) firstEdgePt = [x, y];

      const r = data[pi];
      const g = data[pi + 1];
      const b = data[pi + 2];
      const pxLuma = lumaOf(r, g, b);
      const pxOk = rgbToOklab(r, g, b);
      const pxChroma = Math.hypot(pxOk[1], pxOk[2]);

      let isHalo = false;
      // Bright magenta fringe
      if (r > 190 && b > 190 && g < 110) {
        isHalo = true;
      } else if (pxLuma > 215 && pxChroma < 0.06) {
        // Only classify as a spurious bright sticker halo when stepping inward (away from
        // transparent background) enters darker opaque foreground within 1..3px and is NOT
        // backed by a solid bright garment/veil interior (depth 4..5).
        let outX = 0;
        let outY = 0;
        for (let dy = -1; dy <= 1; dy += 1) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) {
            outY += dy;
            continue;
          }
          for (let dx = -1; dx <= 1; dx += 1) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx;
            if (nx < 0 || nx >= width) {
              outX += dx;
              continue;
            }
            const npi = (ny * width + nx) * 4;
            if (data[npi + 3] < 128) {
              outX += dx;
              outY += dy;
            }
          }
        }
        const outLen = Math.hypot(outX, outY);
        if (outLen > 1e-4) {
          const inX = -outX / outLen;
          const inY = -outY / outLen;
          let hitDarkDepth = 0;
          let brightDeepCount = 0;
          let darkDeepCount = 0;
          let lastSampledX = x;
          let lastSampledY = y;
          for (let d = 1; d <= 5; d += 1) {
            const sx = Math.round(x + inX * d);
            const sy = Math.round(y + inY * d);
            if (sx < 0 || sy < 0 || sx >= width || sy >= height) break;
            if (sx === lastSampledX && sy === lastSampledY) continue;
            lastSampledX = sx;
            lastSampledY = sy;
            const spi = (sy * width + sx) * 4;
            if (data[spi + 3] < 250) break;
            const sl = lumaOf(data[spi], data[spi + 1], data[spi + 2]);
            if (d <= 3 && sl < 155 && hitDarkDepth === 0) {
              hitDarkDepth = d;
            }
            if (d >= 3) {
              if (sl >= 185) brightDeepCount += 1;
              else if (sl < 155) darkDeepCount += 1;
            }
          }
          if (hitDarkDepth > 0 && darkDeepCount >= brightDeepCount) {
            isHalo = true;
          }
        }
      }

      if (isHalo) {
        haloCount += 1;
        if (!worstHaloPt) worstHaloPt = [x, y];
      }
    }
  }

  const hasCutoutAlpha = transparentPixels > 0 && (opaquePixels > 0 || semiTransparentEdgePixels > 0);
  const haloPct = edgeCount > 0 ? (haloCount / edgeCount) * 100 : 0;

  return {
    hasCutoutAlpha,
    transparentPixels,
    opaquePixels,
    semiTransparentEdgePixels,
    edgeCount,
    haloCount,
    haloPct: Number(haloPct.toFixed(2)),
    focusPt: worstHaloPt ?? firstEdgePt ?? [Math.floor(width / 2), Math.floor(height / 2)],
  };
}

/**
 * Compare left edge (x=0) vs right edge (x=w-1) RGB jump for seamless horizontal backgrounds.
 */
function analyzeHorizontalSeam(image) {
  const { width, height, data } = image;
  let sum = 0;
  let maxDelta = 0;
  let count = 0;
  let worstY = Math.floor(height / 2);

  for (let y = 0; y < height; y += 1) {
    const li = (y * width) * 4;
    const ri = (y * width + (width - 1)) * 4;
    if (data[li + 3] === 0 && data[ri + 3] === 0) continue;
    const d = (
      Math.abs(data[li] - data[ri]) +
      Math.abs(data[li + 1] - data[ri + 1]) +
      Math.abs(data[li + 2] - data[ri + 2])
    ) / 3;
    sum += d;
    count += 1;
    if (d > maxDelta) {
      maxDelta = d;
      worstY = y;
    }
  }

  return {
    meanDelta: count > 0 ? Number((sum / count).toFixed(2)) : 0,
    maxDelta: Number(maxDelta.toFixed(2)),
    worstY,
  };
}

/**
 * Measure dead-black void ratio (`luma < 20`) in the top 25% rows of a screenshot.
 */
function analyzeTopVoidRatio(image) {
  const { width, height, data } = image;
  const topRows = Math.max(1, Math.floor(height * 0.25));
  let total = 0;
  let deadBlack = 0;
  for (let y = 0; y < topRows; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const pi = (y * width + x) * 4;
      total += 1;
      if (lumaOf(data[pi], data[pi + 1], data[pi + 2]) < 20) {
        deadBlack += 1;
      }
    }
  }
  return {
    topVoidPct: total > 0 ? Number(((deadBlack / total) * 100).toFixed(2)) : 0,
    topRows,
  };
}

function buildStitchedSeamCrop(image, centerY, cropW = 64, cropH = 64) {
  const crop = createImage(cropW, cropH, [0, 0, 0, 255]);
  const halfW = Math.floor(cropW / 2);
  const y0 = Math.max(0, Math.min(image.height - cropH, centerY - Math.floor(cropH / 2)));
  const hEff = Math.min(cropH, image.height);
  for (let dy = 0; dy < hEff; dy += 1) {
    const sy = y0 + dy;
    // Left half of tile = RIGHT edge of source image (wraps into left edge!)
    for (let dx = 0; dx < halfW; dx += 1) {
      const sx = Math.max(0, Math.min(image.width - 1, image.width - halfW + dx));
      const si = (sy * image.width + sx) * 4;
      const di = (dy * cropW + dx) * 4;
      crop.data[di] = image.data[si];
      crop.data[di + 1] = image.data[si + 1];
      crop.data[di + 2] = image.data[si + 2];
      crop.data[di + 3] = 255;
    }
    // Right half of tile = LEFT edge of source image
    for (let dx = halfW; dx < cropW; dx += 1) {
      const sx = Math.max(0, Math.min(image.width - 1, dx - halfW));
      const si = (sy * image.width + sx) * 4;
      const di = (dy * cropW + dx) * 4;
      crop.data[di] = image.data[si];
      crop.data[di + 1] = image.data[si + 1];
      crop.data[di + 2] = image.data[si + 2];
      crop.data[di + 3] = 255;
    }
  }
  return crop;
}

function extractCrop64(image, cx, cy, cropW = 64, cropH = 64) {
  const cw = Math.min(cropW, image.width);
  const ch = Math.min(cropH, image.height);
  const x0 = Math.max(0, Math.min(image.width - cw, cx - Math.floor(cw / 2)));
  const y0 = Math.max(0, Math.min(image.height - ch, cy - Math.floor(ch / 2)));
  const out = createImage(cropW, cropH, [0, 0, 0, 0]);
  const ox = Math.floor((cropW - cw) / 2);
  const oy = Math.floor((cropH - ch) / 2);
  for (let y = 0; y < ch; y += 1) {
    for (let x = 0; x < cw; x += 1) {
      const si = ((y0 + y) * image.width + (x0 + x)) * 4;
      const di = ((oy + y) * cropW + (ox + x)) * 4;
      out.data[di] = image.data[si];
      out.data[di + 1] = image.data[si + 1];
      out.data[di + 2] = image.data[si + 2];
      out.data[di + 3] = image.data[si + 3];
    }
  }
  return out;
}

function drawTileZoom400(dst, crop, destX, destY, scale = 4, darkMode = false, seamLine = false) {
  const outW = crop.width * scale;
  const outH = crop.height * scale;
  for (let py = 0; py < outH; py += 1) {
    const sy = Math.floor(py / scale);
    for (let px = 0; px < outW; px += 1) {
      const sx = Math.floor(px / scale);
      const dx = destX + px;
      const dy = destY + py;
      if (dx < 0 || dy < 0 || dx >= dst.width || dy >= dst.height) continue;
      let bgR;
      let bgG;
      let bgB;
      if (darkMode) {
        bgR = 14;
        bgG = 16;
        bgB = 22;
      } else {
        const dark = (Math.floor(px / 8) + Math.floor(py / 8)) % 2 === 0;
        const v = dark ? 52 : 76;
        bgR = v;
        bgG = v;
        bgB = v + 4;
      }
      const si = (sy * crop.width + sx) * 4;
      const a = crop.data[si + 3] / 255;
      const di = (dy * dst.width + dx) * 4;
      dst.data[di] = clampByte(crop.data[si] * a + bgR * (1 - a));
      dst.data[di + 1] = clampByte(crop.data[si + 1] * a + bgG * (1 - a));
      dst.data[di + 2] = clampByte(crop.data[si + 2] * a + bgB * (1 - a));
      dst.data[di + 3] = 255;
    }
  }
  if (seamLine) {
    const midX = destX + Math.floor(outW / 2);
    for (let py = 0; py < outH; py += 4) {
      fillRect(dst, midX, destY + py, 1, 2, [255, 80, 80, 255]);
    }
  }
}

/**
 * Render auto-composed 400% nearest-neighbor aesthetic inspection sheet (up to 6 risk crops).
 */
function composeAestheticZoomSheet(candidates, summaryOk) {
  const scale = 4;
  const tileW = 64 * scale; // 256
  const tileH = 64 * scale; // 256
  const pad = 16;
  const headerH = 46;
  const labelH = 38;
  const picked = candidates.slice(0, 6);
  const cols = picked.length <= 1 ? 1 : picked.length <= 4 ? 2 : 3;
  const rows = Math.max(1, Math.ceil(Math.max(1, picked.length) / cols));

  // Each card shows 256x256 on checkerboard (top) OR dark split (half checker + half dark) for maximum halo visibility
  const cardW = tileW;
  const cardH = tileH + labelH;
  const sheetW = Math.max(580, pad + cols * (cardW + pad));
  const sheetH = headerH + pad + rows * (cardH + pad);

  const sheet = createImage(sheetW, sheetH, [16, 18, 24, 255]);
  fillRect(sheet, 0, 0, sheetW, headerH, [10, 12, 16, 255]);
  const badgeCol = summaryOk ? [46, 160, 67, 255] : [218, 54, 51, 255];
  fillRect(sheet, pad, 10, 80, 26, badgeCol);
  drawText(sheet, summaryOk ? 'PASS' : 'FAIL', pad + 16, 16, [255, 255, 255, 255], 2);
  drawText(
    sheet,
    `AESTHETIC AUDIT 400% ZOOM (${picked.length} CROP${picked.length === 1 ? '' : 'S'})`,
    pad + 96,
    16,
    [232, 236, 244, 255],
    2,
  );

  if (picked.length === 0) {
    drawText(sheet, 'NO HIGH-RISK CROPS FOUND', pad, headerH + pad + 24, [150, 210, 160, 255], 2);
    return sheet;
  }

  picked.forEach((item, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x = pad + col * (cardW + pad);
    const y = headerH + pad + row * (cardH + pad);
    const borderCol = item.isError ? [255, 86, 86, 255] : [70, 160, 96, 255];

    fillRect(sheet, x, y, cardW, cardH, [24, 27, 36, 255]);

    if (item.kind === 'top-void') {
      // Show top 25% band scaled proportionally onto tile
      const crop = createImage(64, 64, [20, 22, 28, 255]);
      const src = item.image;
      for (let py = 0; py < 64; py += 1) {
        const sy = Math.min(src.height - 1, Math.floor((py / 64) * src.height));
        for (let px = 0; px < 64; px += 1) {
          const sx = Math.min(src.width - 1, Math.floor((px / 64) * src.width));
          const si = (sy * src.width + sx) * 4;
          const di = (py * 64 + px) * 4;
          crop.data[di] = src.data[si];
          crop.data[di + 1] = src.data[si + 1];
          crop.data[di + 2] = src.data[si + 2];
          crop.data[di + 3] = 255;
        }
      }
      drawTileZoom400(sheet, crop, x, y, scale, true, false);
      // Mark top 25% threshold line in amber/red
      strokeRect(sheet, x, y, tileW, Math.floor(tileH * 0.25), [255, 92, 92, 255], 2);
    } else if (item.kind === 'seam') {
      drawTileZoom400(sheet, item.crop, x, y, scale, true, true);
    } else {
      // Split backdrop: left half checkerboard, right half dark contrast to spot white/dark halos immediately!
      drawTileZoom400(sheet, item.crop, x, y, scale, false, false);
      const half = Math.floor(tileW / 2);
      for (let py = 0; py < tileH; py += 1) {
        const sy = Math.floor(py / scale);
        for (let px = half; px < tileW; px += 1) {
          const sx = Math.floor(px / scale);
          const si = (sy * item.crop.width + sx) * 4;
          const a = item.crop.data[si + 3] / 255;
          const di = ((y + py) * sheet.width + (x + px)) * 4;
          sheet.data[di] = clampByte(item.crop.data[si] * a + 12 * (1 - a));
          sheet.data[di + 1] = clampByte(item.crop.data[si + 1] * a + 14 * (1 - a));
          sheet.data[di + 2] = clampByte(item.crop.data[si + 2] * a + 18 * (1 - a));
          sheet.data[di + 3] = 255;
        }
      }
    }

    strokeRect(sheet, x, y, cardW, cardH, borderCol, 2);
    const shortLabel = path.basename(item.file).slice(0, 32);
    drawText(sheet, shortLabel, x + 6, y + tileH + 7, [232, 236, 244, 255], 1);
    drawText(sheet, item.metricLabel.slice(0, 40), x + 6, y + tileH + 21, item.isError ? [255, 130, 130, 255] : [136, 224, 152, 255], 1);
  });

  return sheet;
}

function isFullyOpaqueImage(image) {
  const { data } = image;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] === 0) return false;
  }
  return true;
}

/**
 * Run pixel-level aesthetic audit across a Godot project or standalone asset file/directory.
 */
export function runAestheticAudit({
  projectDir = null,
  inputPath = null,
  screenshotsDir = null,
  propsDir = null,
  backgroundsDir = null,
  spritesDir = null,
  outDir = null,
  maxHaloPct = 2.5,
  maxSeamDelta = 18,
  maxTopVoidPct = 35,
  pixelArt = false,
  asScreenshots = false,
} = {}) {
  const hasProject = Boolean(projectDir);
  const hasInput = Boolean(inputPath);
  if (hasProject && hasInput) {
    throw new Pilot2DError('Cannot combine --project and --input', 2, 'CONFLICTING_FLAGS');
  }
  if (!hasProject && !hasInput) {
    throw new Pilot2DError('Pass either --project <dir> or --input <file-or-dir>', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(maxHaloPct) || maxHaloPct < 0 || maxHaloPct > 100) {
    throw new Pilot2DError('--max-halo-pct must be in [0, 100]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(maxSeamDelta) || maxSeamDelta < 0 || maxSeamDelta > 255) {
    throw new Pilot2DError('--max-seam-delta must be in [0, 255]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(maxTopVoidPct) || maxTopVoidPct < 0 || maxTopVoidPct > 100) {
    throw new Pilot2DError('--max-top-void-pct must be in [0, 100]', 2, 'USAGE_ERROR');
  }

  const mode = hasProject ? 'project' : 'input';
  const findings = [];
  const metrics = [];
  const zoomCandidates = [];
  let filesScanned = 0;
  let spritesChecked = 0;
  let backgroundsChecked = 0;
  let screenshotsChecked = 0;
  let normalMapsFound = 0;
  let lightConsumersFound = 0;

  let baseRoot = null;
  const pngJobs = []; // { absPath, relPath, category }

  const imageExts = new Set(['.png']);
  const codeExts = new Set(['.tscn', '.gd', '.gdshader']);

  const addUniqueJob = (seenSet, absPath, relPath, category, extra = {}) => {
    if (seenSet.has(absPath)) return;
    seenSet.add(absPath);
    pngJobs.push({ absPath, relPath, category, ...extra });
  };
  const seenJobs = new Set();

  // Resolve optional screenshots directory upfront so project bucket deduplication
  // strictly enforces priority: screenshots -> sprites -> props -> backgrounds.
  let shotFiles = [];
  const shotFileSet = new Set();
  if (screenshotsDir) {
    const safeShotDir = fs.realpathSync(assertSafeDirOrThrow(screenshotsDir, '--screenshots'));
    shotFiles = walkContainedFiles(safeShotDir, safeShotDir, { exts: imageExts });
    for (const sf of shotFiles) {
      shotFileSet.add(sf);
    }
  }

  if (mode === 'project') {
    baseRoot = fs.realpathSync(assertSafeDirOrThrow(projectDir, '--project'));
    const allPngs = walkContainedFiles(baseRoot, baseRoot, { exts: imageExts });
    const allCode = walkContainedFiles(baseRoot, baseRoot, { exts: codeExts });

    // Check active Light2D / void light() consumers across project (comment-stripped)
    for (const codeFile of allCode) {
      const content = fs.readFileSync(codeFile, 'utf8');
      const stripped = stripCommentsForLightScan(content, path.extname(codeFile).toLowerCase());
      if (LIGHT_CONSUMER_RE.test(stripped)) {
        lightConsumersFound += 1;
      }
    }

    const bgPrefix = normalizeSubdirPrefix(backgroundsDir);
    const propsPrefix = normalizeSubdirPrefix(propsDir);
    const spritesPrefix = normalizeSubdirPrefix(spritesDir);

    // Resolve optional explicit subdirs safely
    if (bgPrefix !== null && bgPrefix !== '') resolveContainedPath(baseRoot, bgPrefix, { mustExist: false });
    if (propsPrefix !== null && propsPrefix !== '') resolveContainedPath(baseRoot, propsPrefix, { mustExist: false });
    if (spritesPrefix !== null && spritesPrefix !== '') resolveContainedPath(baseRoot, spritesPrefix, { mustExist: false });

    const hasExplicitBg = bgPrefix !== null;
    const hasExplicitProps = propsPrefix !== null;
    const hasExplicitSprites = spritesPrefix !== null;

    for (const pngFile of allPngs) {
      const rel = toPosixRel(baseRoot, pngFile);
      // 1. screenshots (highest specificity — never stolen by sprites/props/backgrounds)
      if (shotFileSet.has(pngFile)) {
        addUniqueJob(seenJobs, pngFile, rel, 'screenshot');
        continue;
      }
      // Normal maps are always audited for active light consumers
      if (NORMAL_MAP_NAME_RE.test(rel)) {
        normalMapsFound += 1;
        addUniqueJob(seenJobs, pngFile, rel, 'normal-map');
        if (lightConsumersFound === 0) {
          findings.push({
            code: 'AESTHETIC_DEAD_NORMAL_MAP',
            severity: 'error',
            file: rel,
            message: 'Normal map asset exists but project has zero Light2D / PointLight2D / DirectionalLight2D / void light() consumers.',
            observed: 0,
            threshold: 1,
          });
        }
        continue;
      }
      const inSprites = matchesSubdirPrefix(rel, spritesPrefix);
      const inProps = matchesSubdirPrefix(rel, propsPrefix);
      const inBg = matchesSubdirPrefix(rel, bgPrefix);

      // 2. sprites (if overlapping with --props-dir, mark isProp so prop 1-bit AA check still runs)
      if (inSprites) {
        addUniqueJob(seenJobs, pngFile, rel, 'sprite', { isProp: inProps });
      } else if (inProps) {
        // 3. props (runs sprite/prop checks including AESTHETIC_1BIT_ALIASED_CLASH)
        addUniqueJob(seenJobs, pngFile, rel, 'sprite', { isProp: true });
      } else if (inBg || (!hasExplicitBg && BG_HINT_RE.test(rel))) {
        // 4. backgrounds (lowest explicit specificity — never steals child sprite/prop dirs)
        addUniqueJob(seenJobs, pngFile, rel, 'background');
      } else if (!hasExplicitProps && !hasExplicitSprites) {
        addUniqueJob(seenJobs, pngFile, rel, 'sprite');
      }
    }
  } else {
    assertNoNullByte(inputPath, '--input');
    const resolved = path.resolve(inputPath);
    let stat;
    try {
      stat = fs.lstatSync(resolved);
    } catch (err) {
      if (err?.code === 'ENOENT') throw new Pilot2DError('Input path not found', 2, 'ENOENT');
      throw new Pilot2DError(`Cannot inspect --input (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
    }
    if (stat.isSymbolicLink()) {
      throw new Pilot2DError('Path containment violation: refusing symlink for --input', 2, 'SYMLINK_ESCAPE');
    }
    if (stat.isFile()) {
      baseRoot = path.dirname(resolved);
      const realFile = fs.realpathSync(resolved);
      const rel = path.basename(resolved);
      const cat = shotFileSet.has(realFile)
        ? 'screenshot'
        : (BG_HINT_RE.test(rel) ? 'background' : 'sprite');
      addUniqueJob(seenJobs, realFile, rel, cat);
    } else if (stat.isDirectory()) {
      baseRoot = fs.realpathSync(resolved);
      const allPngs = walkContainedFiles(baseRoot, baseRoot, { exts: imageExts });
      const bgPrefix = normalizeSubdirPrefix(backgroundsDir);
      if (bgPrefix !== null && bgPrefix !== '') resolveContainedPath(baseRoot, bgPrefix, { mustExist: false });
      for (const pngFile of allPngs) {
        const rel = toPosixRel(baseRoot, pngFile);
        if (shotFileSet.has(pngFile)) {
          addUniqueJob(seenJobs, pngFile, rel, 'screenshot');
          continue;
        }
        if (NORMAL_MAP_NAME_RE.test(rel)) continue;
        const isBg = matchesSubdirPrefix(rel, bgPrefix) || (bgPrefix === null && BG_HINT_RE.test(rel));
        addUniqueJob(seenJobs, pngFile, rel, isBg ? 'background' : 'sprite');
      }
    } else {
      throw new Pilot2DError('Expected file or directory for --input', 2, 'NOT_FILE');
    }
  }

  // Add any remaining screenshot files from outside project/input root
  for (const sf of shotFiles) {
    const rel = path.basename(sf);
    addUniqueJob(seenJobs, sf, rel, 'screenshot');
  }

  if (pngJobs.length > AESTHETIC_MAX_FILES) {
    throw new Pilot2DError(`Image count (${pngJobs.length}) exceeds DoS cap of ${AESTHETIC_MAX_FILES}`, 2, 'DOS_LIMIT');
  }

  for (const job of pngJobs) {
    const img = decodePng(fs.readFileSync(job.absPath));
    if (img.width > AESTHETIC_MAX_DIM || img.height > AESTHETIC_MAX_DIM) {
      throw new Pilot2DError(
        `Image "${path.basename(job.relPath)}" (${img.width}x${img.height}) exceeds ${AESTHETIC_MAX_DIM}x${AESTHETIC_MAX_DIM} cap`,
        2,
        'IMAGE_TOO_LARGE',
      );
    }
    filesScanned += 1;

    let effectiveCategory = job.category;
    if (mode === 'input' && effectiveCategory !== 'screenshot' && effectiveCategory !== 'normal-map') {
      if (asScreenshots) {
        effectiveCategory = 'screenshot';
      } else if (
        effectiveCategory === 'sprite' &&
        img.width >= 640 &&
        img.height >= 360 &&
        isFullyOpaqueImage(img)
      ) {
        effectiveCategory = 'screenshot';
      }
    }

    if (effectiveCategory === 'normal-map') {
      metrics.push({
        file: job.relPath,
        category: 'normal-map',
        width: img.width,
        height: img.height,
      });
      continue;
    }

    if (effectiveCategory === 'screenshot') {
      screenshotsChecked += 1;
      const voidRes = analyzeTopVoidRatio(img);
      const isErr = voidRes.topVoidPct > maxTopVoidPct;
      if (isErr) {
        findings.push({
          code: 'AESTHETIC_TOP_VOID_RATIO',
          severity: 'error',
          file: job.relPath,
          message: `Top 25% viewport dead-black void ratio ${voidRes.topVoidPct}% exceeds max ${maxTopVoidPct}%.`,
          observed: voidRes.topVoidPct,
          threshold: maxTopVoidPct,
        });
      }
      metrics.push({
        file: job.relPath,
        category: 'screenshot',
        width: img.width,
        height: img.height,
        topVoidPct: voidRes.topVoidPct,
      });
      zoomCandidates.push({
        priority: isErr ? 100 + voidRes.topVoidPct : 5,
        kind: 'top-void',
        isError: isErr,
        file: job.relPath,
        image: img,
        metricLabel: `TOP VOID ${voidRes.topVoidPct}% / ${maxTopVoidPct}%`,
      });
      continue;
    }

    if (effectiveCategory === 'background') {
      backgroundsChecked += 1;
      const seam = analyzeHorizontalSeam(img);
      const isErr = seam.meanDelta > maxSeamDelta;
      if (isErr) {
        findings.push({
          code: 'AESTHETIC_HORIZONTAL_SEAM_JUMP',
          severity: 'error',
          file: job.relPath,
          message: `Horizontal wrap seam mean RGB jump ${seam.meanDelta} (max ${seam.maxDelta}) exceeds max ${maxSeamDelta}.`,
          observed: seam.meanDelta,
          threshold: maxSeamDelta,
        });
      }
      metrics.push({
        file: job.relPath,
        category: 'background',
        width: img.width,
        height: img.height,
        seamMeanDelta: seam.meanDelta,
        seamMaxDelta: seam.maxDelta,
      });
      zoomCandidates.push({
        priority: isErr ? 120 + seam.meanDelta : 10,
        kind: 'seam',
        isError: isErr,
        file: job.relPath,
        crop: buildStitchedSeamCrop(img, seam.worstY, 64, 64),
        metricLabel: `SEAM MEAN=${seam.meanDelta} MAX=${seam.maxDelta}`,
      });
      continue;
    }

    // Sprite / prop checks
    spritesChecked += 1;
    const sp = analyzeSpriteImage(img);
    let itemErr = false;

    if (sp.hasCutoutAlpha) {
      if (sp.haloPct > maxHaloPct) {
        itemErr = true;
        findings.push({
          code: 'AESTHETIC_STICKER_HALO',
          severity: 'error',
          file: job.relPath,
          message: `Boundary sticker halo / fringe rate ${sp.haloPct}% exceeds max ${maxHaloPct}%.`,
          observed: sp.haloPct,
          threshold: maxHaloPct,
        });
      }
      if (!pixelArt && img.width >= 64 && img.height >= 64 && sp.semiTransparentEdgePixels === 0) {
        itemErr = true;
        findings.push({
          code: 'AESTHETIC_1BIT_ALIASED_CLASH',
          severity: 'error',
          file: job.relPath,
          message: 'Transparent sprite (>=64x64) has 0 semi-transparent AA edge pixels (1-bit jagged cutout).',
          observed: 0,
          threshold: 1,
        });
      }
    }

    metrics.push({
      file: job.relPath,
      category: 'sprite',
      width: img.width,
      height: img.height,
      semiTransparentEdgePixels: sp.semiTransparentEdgePixels,
      haloPct: sp.haloPct,
    });

    if (sp.hasCutoutAlpha) {
      const label = `HALO=${sp.haloPct}% AA=${sp.semiTransparentEdgePixels}`;
      zoomCandidates.push({
        priority: itemErr ? 150 + sp.haloPct + (sp.semiTransparentEdgePixels === 0 ? 40 : 0) : 20,
        kind: 'sprite',
        isError: itemErr,
        file: job.relPath,
        crop: extractCrop64(img, sp.focusPt[0], sp.focusPt[1], 64, 64),
        metricLabel: label,
      });
    }
  }

  zoomCandidates.sort((a, b) => b.priority - a.priority);

  let zoomSheetFile = null;
  if (outDir) {
    const safeOutDir = assertSafeOutDir(outDir);
    ensureDir(safeOutDir);
    resolveContainedPath(safeOutDir, AESTHETIC_ZOOM_FILE, { mustExist: false, rejectSymlinkLeaf: true });
    resolveContainedPath(safeOutDir, AESTHETIC_REPORT_FILE, { mustExist: false, rejectSymlinkLeaf: true });

    const sheet = composeAestheticZoomSheet(zoomCandidates, findings.length === 0);
    writeFileContained(safeOutDir, AESTHETIC_ZOOM_FILE, encodePng(sheet));
    zoomSheetFile = AESTHETIC_ZOOM_FILE;
  }

  const ok = findings.length === 0;
  const report = {
    $schema: AESTHETIC_AUDIT_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    ok,
    mode,
    pixelArt: Boolean(pixelArt),
    limits: {
      maxHaloPct,
      maxSeamDelta,
      maxTopVoidPct,
    },
    summary: {
      filesScanned,
      spritesChecked,
      backgroundsChecked,
      screenshotsChecked,
      normalMapsFound,
      lightConsumersFound,
      errorCount: findings.length,
    },
    zoomSheetFile,
    findings,
    metrics,
  };

  const validation = validateAestheticAuditReport(report);
  if (!validation.ok) {
    throw new Pilot2DError(
      `Generated aesthetic-audit-report.json failed schema validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'INVALID_AESTHETIC_AUDIT_REPORT',
    );
  }

  if (outDir) {
    const safeOutDir = assertSafeOutDir(outDir);
    writeFileContained(safeOutDir, AESTHETIC_REPORT_FILE, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  return {
    report,
    reportFile: outDir ? AESTHETIC_REPORT_FILE : null,
    zoomSheetFile,
    exitCode: ok ? 0 : 1,
  };
}
