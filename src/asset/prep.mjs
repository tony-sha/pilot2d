import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureDir,
  Pilot2DError,
  resolveContainedPath,
  sanitizeFileStem,
  writeFileContained,
} from '../security/safe-io.mjs';
import { decodePng, encodePng } from '../imaging/png.mjs';
import { applyMatte, normalizeKeyColorHex } from '../imaging/matte.mjs';
import { applyPaletteCalibration } from '../imaging/palette.mjs';
import { generateNormalMap } from '../imaging/normal-map.mjs';
import { buildResPath, formatCanvasTextureTres } from '../imaging/godot-resources.mjs';

/**
 * Validate `--key-color` CLI flag (`#RRGGBB`, `RRGGBB`, or `'auto'`).
 */
export function parseKeyColorOption(raw) {
  if (raw === undefined || raw === null) return 'auto';
  if (typeof raw !== 'string') {
    throw new Pilot2DError('--key-color must be #RRGGBB or "auto"', 2, 'INVALID_COLOR');
  }
  const trimmed = raw.trim();
  if (trimmed.toLowerCase() === 'auto') return 'auto';
  return normalizeKeyColorHex(trimmed);
}

/**
 * Prepare a sprite/prop asset: soft multi-key matting + de-halo + palette calibration + SDF normal map.
 */
export function prepAsset({
  inputPath,
  artBible,
  outDir,
  matteMode = 'chroma',
  keyColor = 'auto',
  tolerance,
  feather = 18,
  normalY,
  godotTres = false,
  resRoot = 'res://assets/sprites',
  dither = false,
  cleanPockets = false,
}) {
  const resolvedKeyColor = parseKeyColorOption(keyColor);
  if (!Number.isFinite(feather) || feather < 0 || feather > 120) {
    throw new Pilot2DError('--feather must be a number in [0, 120]', 2, 'USAGE_ERROR');
  }
  const effectiveNormalY = normalY ?? artBible.normalMapDefaults.convention;
  if (effectiveNormalY !== 'opengl' && effectiveNormalY !== 'directx') {
    throw new Pilot2DError(
      `Invalid --normal-y "${effectiveNormalY}". Expected "opengl" or "directx"`,
      2,
      'USAGE_ERROR',
    );
  }

  const resolvedIn = path.resolve(inputPath);
  if (!fs.existsSync(resolvedIn)) {
    throw new Pilot2DError(`Input PNG not found: "${inputPath}"`, 2, 'ENOENT');
  }
  const stat = fs.lstatSync(resolvedIn);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Pilot2DError(`Refusing non-regular or symlinked input PNG: "${path.basename(resolvedIn)}"`, 2, 'SYMLINK_ESCAPE');
  }

  const rawImage = decodePng(fs.readFileSync(resolvedIn));
  const stem = sanitizeFileStem(path.basename(resolvedIn, path.extname(resolvedIn)), 'sprite');

  let tempAiOut = null;
  let matted;
  try {
    if (matteMode === 'ai') {
      tempAiOut = path.join(os.tmpdir(), `pilot2d-ai-${process.pid}-${Date.now()}.png`);
    }
    matted = applyMatte(rawImage, matteMode, {
      keyColor: resolvedKeyColor,
      ...(tolerance !== undefined ? { tolerance } : {}),
      feather,
      edgeDilationPx: 3,
      cleanPockets: Boolean(cleanPockets),
      inputFilePath: resolvedIn,
      tempOutPath: tempAiOut,
    });
  } finally {
    if (tempAiOut && fs.existsSync(tempAiOut)) {
      fs.unlinkSync(tempAiOut);
    }
  }

  const calibrated = applyPaletteCalibration(matted.image, artBible, { dither });
  const normal = generateNormalMap(calibrated.image, {
    convention: effectiveNormalY,
    sdfBevelPx: artBible.normalMapDefaults.sdfBevelPx,
    microReliefWeight: artBible.normalMapDefaults.microReliefWeight,
  });

  ensureDir(outDir);
  const diffuseName = `${stem}.png`;
  const normalName = `${stem}_n.png`;
  let tresName = null;
  let tresContent = null;
  if (godotTres) {
    tresName = `${stem}.tres`;
    tresContent = formatCanvasTextureTres({
      diffuseResPath: buildResPath(resRoot, diffuseName),
      normalResPath: buildResPath(resRoot, normalName),
    });
  }
  // Pre-validate every output target inside outDir before writing
  resolveContainedPath(outDir, diffuseName, { mustExist: false, rejectSymlinkLeaf: true });
  resolveContainedPath(outDir, normalName, { mustExist: false, rejectSymlinkLeaf: true });
  if (tresName) {
    resolveContainedPath(outDir, tresName, { mustExist: false, rejectSymlinkLeaf: true });
  }
  writeFileContained(outDir, diffuseName, encodePng(calibrated.image));
  writeFileContained(outDir, normalName, encodePng(normal.image));
  if (tresName && tresContent !== null) {
    writeFileContained(outDir, tresName, tresContent, 'utf8');
  }

  return {
    ok: true,
    inputFile: path.basename(resolvedIn),
    width: calibrated.image.width,
    height: calibrated.image.height,
    outputs: {
      diffuse: diffuseName,
      normal: normalName,
      ...(tresName ? { tres: tresName } : {}),
    },
    matte: matted.meta,
    palette: calibrated.meta,
    normal: normal.meta,
  };
}
