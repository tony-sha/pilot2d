import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensureDir,
  Pilot2DError,
  readBinaryFileSafe,
  readJsonFileSafe,
  resolveContainedPath,
  sanitizeFileStem,
  writeFileContained,
} from '../security/safe-io.mjs';
import {
  ALLOWED_INPAINT_STRATEGIES,
  validateArtGenSpec,
  validateArtGenReport,
  ART_GEN_REPORT_SCHEMA_URI,
} from '../schema/art-gen.mjs';
import { validateArtBible } from '../schema/art-bible.mjs';
import {
  blitImage,
  createImage,
  decodePng,
  drawLine,
  drawText,
  encodePng,
  fillRect,
  resizeBilinear,
  setPixel,
  strokeRect,
} from '../imaging/png.mjs';
import { applyMatte } from '../imaging/matte.mjs';
import { applyPaletteCalibration } from '../imaging/palette.mjs';
import { generateNormalMap } from '../imaging/normal-map.mjs';
import { buildResPath, formatCanvasTextureTres } from '../imaging/godot-resources.mjs';
import { synthesizeNormalizedMask, enforceInpaintPixelLock } from './mask-synth.mjs';
import { buildComfyWorkflowGraph } from './comfyui-workflow.mjs';
import {
  assertSafeComfyEndpoint,
  createComfyClient,
  DEFAULT_COMFY_TIMEOUT_MS,
} from './comfyui-client.mjs';
import {
  checkRemoteGpuBusy,
  openSshTunnel,
  remoteComfyUp,
  SSH_KEEPALIVE_ARGS,
  validatePort,
  validateSshHost,
  validateWindowsPath,
} from './comfyui-remote.mjs';

const MAX_INPUT_IMAGE_BYTES = 50 * 1024 * 1024;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function fillCircle(img, cx, cy, r, color) {
  const [cr, cg, cb, ca = 255] = color;
  const r2 = r * r;
  const x0 = Math.max(0, Math.floor(cx - r));
  const y0 = Math.max(0, Math.floor(cy - r));
  const x1 = Math.min(img.width - 1, Math.ceil(cx + r));
  const y1 = Math.min(img.height - 1, Math.ceil(cy + r));
  for (let y = y0; y <= y1; y += 1) {
    const dy = y - cy;
    for (let x = x0; x <= x1; x += 1) {
      const dx = x - cx;
      if (dx * dx + dy * dy <= r2) {
        setPixel(img, x, y, cr, cg, cb, ca);
      }
    }
  }
}

function fillEllipse(img, cx, cy, rx, ry, color) {
  const [cr, cg, cb, ca = 255] = color;
  const x0 = Math.max(0, Math.floor(cx - rx));
  const y0 = Math.max(0, Math.floor(cy - ry));
  const x1 = Math.min(img.width - 1, Math.ceil(cx + rx));
  const y1 = Math.min(img.height - 1, Math.ceil(cy + ry));
  for (let y = y0; y <= y1; y += 1) {
    const ny = (y - cy) / ry;
    for (let x = x0; x <= x1; x += 1) {
      const nx = (x - cx) / rx;
      if (nx * nx + ny * ny <= 1) {
        setPixel(img, x, y, cr, cg, cb, ca);
      }
    }
  }
}

function drawCheckerboard(img, x0, y0, w, h, cell = 12) {
  const dark = [34, 38, 48, 255];
  const light = [52, 57, 70, 255];
  for (let y = 0; y < h; y += cell) {
    for (let x = 0; x < w; x += cell) {
      const col = ((Math.floor(x / cell) + Math.floor(y / cell)) & 1) === 0 ? light : dark;
      fillRect(img, x0 + x, y0 + y, Math.min(cell, w - x), Math.min(cell, h - y), col);
    }
  }
}

/**
 * Generate a deterministic procedural candidate RGBA8 image for `--backend mock`.
 */
function generateMockCandidate({ mode, width, height, seed, candidateIndex, baseImage, maskRgba }) {
  const rng = mulberry32((seed ^ Math.imul(candidateIndex + 1, 0x9e3779b1)) >>> 0);

  if (mode === 'portrait-cutout') {
    // Transparent background (alpha=0) with a stylized layered bust silhouette
    const img = createImage(width, height, [0, 0, 0, 0]);
    const cx = width * (0.48 + (rng() - 0.5) * 0.06);
    const hueChoice = Math.floor(rng() * 4);
    const accentPalettes = [
      [204, 48, 62, 255],
      [224, 168, 56, 255],
      [78, 152, 186, 255],
      [168, 92, 148, 255],
    ];
    const accent = accentPalettes[(hueChoice + candidateIndex) % accentPalettes.length];
    const coatTone = 28 + Math.floor(rng() * 24);
    const skinTone = 205 + Math.floor(rng() * 28);
    const rim = [
      Math.min(255, coatTone + 130),
      Math.min(255, coatTone + 124),
      Math.min(255, coatTone + 114),
      255,
    ];

    // Cloak / shoulders
    fillEllipse(img, cx, height * 0.90, width * (0.31 + rng() * 0.05), height * 0.34, [coatTone, coatTone + 4, coatTone + 12, 255]);
    fillEllipse(img, cx, height * 0.86, width * 0.25, height * 0.26, [coatTone + 14, coatTone + 16, coatTone + 22, 255]);

    // Scarf / lapel accent
    fillEllipse(img, cx, height * 0.65, width * 0.14, height * 0.08, accent);
    fillRect(img, cx - width * 0.035, height * 0.68, width * 0.07, height * 0.26, accent);

    // Neck
    fillRect(img, cx - width * 0.055, height * 0.48, width * 0.11, height * 0.16, [skinTone - 28, skinTone - 32, skinTone - 38, 255]);

    // Head
    const headY = height * 0.38;
    const headRx = width * (0.14 + (rng() - 0.5) * 0.02);
    const headRy = height * (0.16 + (rng() - 0.5) * 0.015);
    fillEllipse(img, cx, headY, headRx, headRy, [skinTone, skinTone - 8, skinTone - 18, 255]);
    // Stylized shadow half
    fillEllipse(img, cx + headRx * 0.32, headY + 2, headRx * 0.65, headRy * 0.88, [skinTone - 56, skinTone - 60, skinTone - 64, 150]);

    // Hair / headwear variation per candidate
    const hairCol = [coatTone - 6, coatTone - 2, coatTone + 6, 255];
    if (candidateIndex % 2 === 0) {
      fillEllipse(img, cx, headY - headRy * 0.62, headRx * 1.18, headRy * 0.52, hairCol);
      fillRect(img, cx - headRx * 1.55, headY - headRy * 0.58, headRx * 3.1, headRy * 0.16, hairCol);
    } else {
      fillEllipse(img, cx, headY - headRy * 0.55, headRx * 1.12, headRy * 0.64, hairCol);
      fillEllipse(img, cx - headRx * 0.92, headY + headRy * 0.15, headRx * 0.28, headRy * 0.72, hairCol);
      fillEllipse(img, cx + headRx * 0.92, headY + headRy * 0.15, headRx * 0.28, headRy * 0.72, hairCol);
    }

    // Crisp rim highlight line on left shoulder/jaw
    drawLine(img, cx - headRx * 0.9, headY - headRy * 0.2, cx - headRx * 0.7, headY + headRy * 0.6, rim);
    drawLine(img, cx - width * 0.22, height * 0.66, cx - width * 0.29, height * 0.94, rim);

    // Eyes
    fillRect(img, cx - headRx * 0.42, headY - 2, Math.max(4, Math.round(width * 0.025)), Math.max(3, Math.round(height * 0.015)), [24, 24, 30, 255]);
    fillRect(img, cx + headRx * 0.18, headY - 2, Math.max(4, Math.round(width * 0.025)), Math.max(3, Math.round(height * 0.015)), [24, 24, 30, 255]);

    return img;
  }

  if (mode === 'inpaint-variant' && baseImage && maskRgba) {
    // Generate distinct seeded pattern that intentionally differs everywhere,
    // then composite through enforceInpaintPixelLock for bit-exact exterior guarantee.
    const generated = createImage(width, height, [
      30 + Math.floor(rng() * 140),
      20 + Math.floor(rng() * 120),
      40 + Math.floor(rng() * 140),
      255,
    ]);
    const accentSets = [
      [216, 54, 68, 255],
      [228, 174, 58, 255],
      [82, 168, 198, 255],
      [196, 118, 214, 255],
    ];
    const accent = accentSets[candidateIndex % accentSets.length];
    const cx = width * (0.35 + rng() * 0.30);
    const cy = height * (0.35 + rng() * 0.30);

    // Compute masked bounding box to place focal motif right inside the mask
    let minX = width;
    let minY = height;
    let maxX = 0;
    let maxY = 0;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (maskRgba[(y * width + x) * 4] > 128) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    const mx = minX < maxX ? (minX + maxX) * 0.5 : cx;
    const my = minY < maxY ? (minY + maxY) * 0.5 : cy;
    const mr = minX < maxX ? Math.max(12, Math.min(maxX - minX, maxY - minY) * 0.42) : Math.min(width, height) * 0.16;

    // Cross-hatched dark recess + glowing relic/lantern motif
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const hatch = ((x + y + candidateIndex * 3) % 9 === 0) ? 14 : 0;
        const baseL = 26 + ((y * 28) / height) + hatch;
        setPixel(generated, x, y, baseL, baseL + 2, baseL + 8, 255);
      }
    }
    fillCircle(generated, mx, my, mr * 1.15, [accent[0], accent[1], accent[2], 70]);
    fillCircle(generated, mx, my, mr * 0.72, [accent[0], accent[1], accent[2], 190]);
    fillCircle(generated, mx, my, mr * 0.36, [242, 236, 222, 255]);
    strokeRect(generated, mx - mr * 0.85, my - mr * 0.85, mr * 1.7, mr * 1.7, accent, 3);
    // Intentionally stamp a differing marker on unmasked (0,0) corner to prove pixel-lock strips it
    fillRect(generated, 0, 0, Math.min(16, width), Math.min(16, height), [255, 0, 255, 255]);
    return generated;
  }

  // Default: style-txt2img moody engraving landscape/architecture
  const img = createImage(width, height, [16, 18, 24, 255]);
  const horizonY = Math.round(height * (0.58 + (rng() - 0.5) * 0.14));
  const skyTop = [14 + Math.floor(rng() * 14), 16 + Math.floor(rng() * 14), 24 + Math.floor(rng() * 18)];
  const skyLow = [54 + Math.floor(rng() * 26), 56 + Math.floor(rng() * 24), 66 + Math.floor(rng() * 26)];

  for (let y = 0; y < horizonY; y += 1) {
    const t = y / Math.max(1, horizonY);
    const r = Math.round(skyTop[0] + (skyLow[0] - skyTop[0]) * t);
    const g = Math.round(skyTop[1] + (skyLow[1] - skyTop[1]) * t);
    const b = Math.round(skyTop[2] + (skyLow[2] - skyTop[2]) * t);
    for (let x = 0; x < width; x += 1) {
      const grain = ((x * 17 + y * 31 + seed) & 7) === 0 ? -5 : 0;
      const hatch = (y % 6 === 0 && (x + y + candidateIndex * 5) % 10 < 2) ? -8 : 0;
      setPixel(
        img,
        x,
        y,
        Math.max(0, Math.min(255, r + grain + hatch)),
        Math.max(0, Math.min(255, g + grain + hatch)),
        Math.max(0, Math.min(255, b + grain + hatch)),
        255,
      );
    }
  }

  // Ground plane
  for (let y = horizonY; y < height; y += 1) {
    const t = (y - horizonY) / Math.max(1, height - horizonY);
    const v = Math.round(28 - t * 14);
    for (let x = 0; x < width; x += 1) {
      const plank = (y % Math.max(6, Math.round(12 + t * 14)) === 0) ? -6 : 0;
      setPixel(img, x, y, Math.max(6, v + plank), Math.max(6, v + 2 + plank), Math.max(8, v + 7 + plank), 255);
    }
  }

  // Accent moon/lantern glow
  const accentOptions = [
    [206, 48, 62],
    [224, 168, 56],
    [232, 224, 204],
    [120, 174, 204],
  ];
  const acc = accentOptions[candidateIndex % accentOptions.length];
  const orbX = width * (0.24 + rng() * 0.52);
  const orbY = height * (0.22 + rng() * 0.24);
  const orbR = Math.min(width, height) * (0.09 + rng() * 0.05);
  fillCircle(img, orbX, orbY, orbR * 2.1, [acc[0], acc[1], acc[2], 32]);
  fillCircle(img, orbX, orbY, orbR * 1.35, [acc[0], acc[1], acc[2], 76]);
  fillCircle(img, orbX, orbY, orbR, [acc[0], acc[1], acc[2], 235]);

  // Architectural silhouettes / columns
  const cols = 4 + Math.floor(rng() * 4);
  for (let c = 0; c < cols; c += 1) {
    const bw = Math.round(width * (0.05 + rng() * 0.09));
    const bh = Math.round(height * (0.18 + rng() * 0.34));
    const bx = Math.round(rng() * (width - bw));
    const by = horizonY - bh + Math.round(height * 0.06);
    fillRect(img, bx, by, bw, bh, [14, 15, 20, 255]);
    strokeRect(img, bx, by, bw, bh, [68, 72, 84, 255], 1);
    if (rng() > 0.35) {
      const wx = bx + Math.round(bw * 0.35);
      const wy = by + Math.round(bh * 0.25);
      fillRect(img, wx, wy, Math.max(4, Math.round(bw * 0.3)), Math.max(6, Math.round(bh * 0.16)), [acc[0], acc[1], acc[2], 200]);
    }
  }

  return img;
}

/**
 * Pure-Node candidate contact sheet generator (1xN for 1..2, 2x2 for 3..4).
 */
export function composeCandidateContactSheet({
  assetId,
  mode,
  candidates,
  selectedIndex = 0,
  outDir,
  outFile = 'contact-sheet.png',
  outPath,
}) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new Pilot2DError('composeCandidateContactSheet requires at least 1 candidate', 2, 'NO_CANDIDATES');
  }
  const targetDir = outDir ?? (outPath ? path.dirname(outPath) : null);
  const targetFile = outDir ? outFile : (outPath ? path.basename(outPath) : null);
  if (!targetDir || !targetFile) {
    throw new Pilot2DError('composeCandidateContactSheet requires outDir or outPath', 2, 'INVALID_ARGS');
  }

  const count = candidates.length;
  const cols = count <= 2 ? count : 2;
  const rows = Math.ceil(count / cols);
  const cellW = 360;
  const cellImgH = 240;
  const cellHudH = 44;
  const gap = 14;
  const headerH = 56;
  const canvasW = gap + cols * (cellW + gap);
  const canvasH = headerH + gap + rows * (cellImgH + cellHudH + gap);

  const sheet = createImage(canvasW, canvasH, [15, 17, 23, 255]);
  fillRect(sheet, 0, 0, canvasW, headerH, [10, 12, 17, 255]);
  fillRect(sheet, gap, 14, 84, 28, [46, 160, 67, 255]);
  drawText(sheet, 'ARTGEN', gap + 7, 21, [255, 255, 255, 255], 2);

  const headerLine = `${String(assetId).slice(0, 26)} | ${String(mode).toUpperCase()} | N=${count}`;
  drawText(sheet, headerLine.slice(0, 56), gap + 98, 21, [232, 236, 244, 255], 2);

  candidates.forEach((cand, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x = gap + col * (cellW + gap);
    const y = headerH + gap + row * (cellImgH + cellHudH + gap);
    const isSelected = idx === selectedIndex;

    fillRect(sheet, x, y, cellW, cellImgH + cellHudH, [24, 27, 36, 255]);
    drawCheckerboard(sheet, x, y, cellW, cellImgH, 12);

    const img = cand.image;
    const scale = Math.min(cellW / img.width, cellImgH / img.height);
    const dw = Math.max(1, Math.round(img.width * scale));
    const dh = Math.max(1, Math.round(img.height * scale));
    const thumb = resizeBilinear(img, dw, dh);
    blitImage(sheet, thumb, x + Math.floor((cellW - dw) * 0.5), y + Math.floor((cellImgH - dh) * 0.5));

    const borderColor = isSelected ? [242, 180, 65, 255] : [72, 80, 96, 255];
    strokeRect(sheet, x, y, cellW, cellImgH + cellHudH, borderColor, isSelected ? 3 : 2);

    const tag = `#${cand.index} SEED=${cand.seed}${isSelected ? ' *SEL' : ''}`;
    drawText(sheet, tag.slice(0, 32), x + 10, y + cellImgH + 10, isSelected ? [242, 196, 86, 255] : [220, 226, 236, 255], 2);
    const sub = `${img.width}X${img.height} | ${String(cand.file ?? '').slice(0, 30)}`;
    drawText(sheet, sub.slice(0, 52), x + 10, y + cellImgH + 29, [160, 168, 184, 255], 1);
  });

  ensureDir(targetDir);
  const pngBuf = encodePng(sheet);
  writeFileContained(targetDir, targetFile, pngBuf);
  return { file: targetFile, width: canvasW, height: canvasH, bytes: pngBuf.length };
}

function extractFirstOutputImage(historyEntry) {
  const outputs = historyEntry?.outputs;
  if (!outputs || typeof outputs !== 'object') {
    throw new Pilot2DError('ComfyUI history completed without output images', 1, 'COMFY_NO_OUTPUT');
  }
  for (const nodeOut of Object.values(outputs)) {
    if (Array.isArray(nodeOut?.images) && nodeOut.images.length > 0) {
      const img = nodeOut.images[0];
      if (img?.filename) {
        return {
          filename: String(img.filename),
          subfolder: String(img.subfolder ?? ''),
          type: String(img.type ?? 'output'),
        };
      }
    }
  }
  throw new Pilot2DError('ComfyUI history contained no image descriptors', 1, 'COMFY_NO_OUTPUT');
}

function loadSpecRefImage(specBaseDir, relPath) {
  const safePath = resolveContainedPath(specBaseDir, relPath, { mustExist: true });
  const buf = readBinaryFileSafe(safePath, MAX_INPUT_IMAGE_BYTES);
  const img = decodePng(buf);
  return { safePath, buf, img, basename: path.basename(safePath) };
}

/**
 * Execute the full pilot2d P1-A art generation pipeline (`mock` | `comfyui-local` | `comfyui-remote`).
 */
export async function runArtGen(options = {}) {
  const {
    spec: specInput,
    specPath,
    outDir,
    backend = 'mock',
    endpoint = 'http://127.0.0.1:8188',
    host,
    port = 8188,
    comfyDir,
    busyProcs,
    seed: seedOverride,
    candidates: candidatesOverride,
    select = 0,
    inpaintStrategy: inpaintStrategyOverride,
    workflowOverride,
    timeoutMs = DEFAULT_COMFY_TIMEOUT_MS,
    pollIntervalMs = 250,
    prep = false,
    artBiblePath,
    matte,
    keyColor,
    normalY,
    godotTres = false,
    resRoot,
    dither = false,
    dryRun = false,
    // Injectable dependencies for deterministic offline tests
    fetchImpl = globalThis.fetch,
    execFileImpl,
    checkGpuBusyImpl = checkRemoteGpuBusy,
    openTunnelImpl = openSshTunnel,
  } = options;

  if (backend !== 'mock' && backend !== 'comfyui-local' && backend !== 'comfyui-remote') {
    throw new Pilot2DError(
      `Invalid --backend "${backend}". Expected: mock, comfyui-local, or comfyui-remote`,
      2,
      'USAGE_ERROR',
    );
  }
  if (
    inpaintStrategyOverride !== undefined &&
    (typeof inpaintStrategyOverride !== 'string' || !ALLOWED_INPAINT_STRATEGIES.includes(inpaintStrategyOverride))
  ) {
    throw new Pilot2DError(
      `Invalid --inpaint-strategy "${inpaintStrategyOverride}". Expected: ${ALLOWED_INPAINT_STRATEGIES.join(' or ')}`,
      2,
      'USAGE_ERROR',
    );
  }

  let spec = specInput;
  let specBaseDir = options.specBaseDir ?? process.cwd();
  if (!spec) {
    if (!specPath) {
      throw new Pilot2DError('Missing required --spec <art-gen-spec.json>', 2, 'USAGE_ERROR');
    }
    spec = readJsonFileSafe(specPath);
    specBaseDir = path.dirname(path.resolve(specPath));
  }

  const specValidation = validateArtGenSpec(spec);
  if (!specValidation.ok) {
    const err = new Pilot2DError(
      `Schema validation failed for art-gen-spec (${specValidation.errors.length} error(s))`,
      1,
      'VALIDATION_ERROR',
    );
    err.validationErrors = specValidation.errors;
    throw err;
  }

  const baseSeed = seedOverride !== undefined ? seedOverride : (spec.seed ?? 0);
  if (!Number.isInteger(baseSeed) || baseSeed < 0 || baseSeed > 4294967295) {
    throw new Pilot2DError('--seed must be an integer in [0, 4294967295]', 2, 'USAGE_ERROR');
  }
  const candidateCount = candidatesOverride !== undefined ? candidatesOverride : (spec.candidates ?? 1);
  if (!Number.isInteger(candidateCount) || candidateCount < 1 || candidateCount > 4) {
    throw new Pilot2DError('--candidates must be an integer in [1, 4]', 2, 'USAGE_ERROR');
  }
  const selectedCandidateIndex = select;
  if (!Number.isInteger(selectedCandidateIndex) || selectedCandidateIndex < 0 || selectedCandidateIndex >= candidateCount) {
    throw new Pilot2DError(`--select must be an integer in [0, ${candidateCount - 1}]`, 2, 'USAGE_ERROR');
  }

  // Validate endpoint/host safety up-front (even before dry-run!)
  let safeEndpoint = null;
  if (backend === 'comfyui-local') {
    safeEndpoint = assertSafeComfyEndpoint(endpoint);
  }
  let safeHost = null;
  let safePort = null;
  let safeComfyDir;
  if (backend === 'comfyui-remote') {
    if (!host) {
      throw new Pilot2DError('Backend "comfyui-remote" requires --host <sshHost>', 2, 'USAGE_ERROR');
    }
    safeHost = validateSshHost(host);
    safePort = validatePort(port, 'port');
    safeComfyDir = comfyDir !== undefined ? validateWindowsPath(comfyDir) : undefined;
  }

  // Validate and load workflow override JSON if given
  let parsedOverride;
  if (workflowOverride !== undefined) {
    parsedOverride = typeof workflowOverride === 'string'
      ? readJsonFileSafe(workflowOverride)
      : workflowOverride;
  }

  // Resolve and load referenced images safely inside specBaseDir
  const loadedRefs = {};
  if (spec.styleRef) loadedRefs.styleRef = loadSpecRefImage(specBaseDir, spec.styleRef);
  if (spec.characterRef) loadedRefs.characterRef = loadSpecRefImage(specBaseDir, spec.characterRef);
  if (spec.controlGuide?.path) loadedRefs.controlGuide = loadSpecRefImage(specBaseDir, spec.controlGuide.path);
  if (spec.baseImage) loadedRefs.baseImage = loadSpecRefImage(specBaseDir, spec.baseImage);
  if (spec.maskImage) loadedRefs.maskImage = loadSpecRefImage(specBaseDir, spec.maskImage);

  const { width, height } = spec.resolution;
  const modelProfile = spec.modelProfile ?? 'sdxl-ipadapter';
  const effectiveInpaintStrategy = inpaintStrategyOverride ?? spec.inpaintStrategy ?? 'latent-noise-mask';

  // Build mask RGBA for inpaint-variant
  let maskRgba = null;
  let maskPngBuf = null;
  let baseImgForLock = null;
  if (spec.mode === 'inpaint-variant') {
    baseImgForLock = loadedRefs.baseImage.img;
    if (baseImgForLock.width !== width || baseImgForLock.height !== height) {
      baseImgForLock = resizeBilinear(baseImgForLock, width, height);
    }
    if (spec.regionsNorm) {
      maskRgba = synthesizeNormalizedMask({
        width,
        height,
        regionsNorm: spec.regionsNorm,
        featherPx: spec.featherPx ?? 12,
      });
    } else {
      const mImg = loadedRefs.maskImage.img;
      const resized = mImg.width === width && mImg.height === height
        ? mImg
        : resizeBilinear(mImg, width, height);
      maskRgba = resized.data;
    }
    maskPngBuf = encodePng({ width, height, data: maskRgba });
  }

  // Prepare planned graphs for dry-run and actual execution
  const uploadedPreview = {
    ...(loadedRefs.styleRef ? { styleRef: loadedRefs.styleRef.basename } : {}),
    ...(loadedRefs.characterRef ? { characterRef: loadedRefs.characterRef.basename } : {}),
    ...(loadedRefs.controlGuide ? { controlGuide: loadedRefs.controlGuide.basename } : {}),
    ...(loadedRefs.baseImage ? { baseImage: loadedRefs.baseImage.basename } : {}),
    ...(spec.mode === 'inpaint-variant' ? { maskImage: 'mask.png' } : {}),
  };

  const plannedGraphs = [];
  for (let i = 0; i < candidateCount; i += 1) {
    const cSeed = (baseSeed + i) >>> 0;
    plannedGraphs.push({
      index: i,
      seed: cSeed,
      graph: buildComfyWorkflowGraph(spec, uploadedPreview, cSeed, {
        workflowOverride: parsedOverride,
        inpaintStrategy: effectiveInpaintStrategy,
      }),
    });
  }

  if (dryRun) {
    const payload = {
      ok: true,
      dryRun: true,
      backend,
      assetId: spec.assetId,
      mode: spec.mode,
      modelProfile,
      ...(spec.mode === 'inpaint-variant' ? { inpaintStrategy: effectiveInpaintStrategy } : {}),
      resolution: spec.resolution,
      seed: baseSeed,
      candidateCount,
      selectedCandidateIndex,
      plannedGraphs,
    };
    if (backend === 'comfyui-remote') {
      const gpuCheck = checkGpuBusyImpl({
        host: safeHost,
        extraBusyProcesses: busyProcs,
        execFileImpl,
        dryRun: true,
      });
      const upPlan = remoteComfyUp({
        host: safeHost,
        port: safePort,
        comfyDir: safeComfyDir,
        busyProcs,
        dryRun: true,
        execFileImpl,
        checkGpuBusyImpl,
      });
      payload.remote = {
        host: safeHost,
        port: safePort,
        ...(safeComfyDir ? { comfyDir: safeComfyDir } : {}),
        sshKeepaliveArgs: SSH_KEEPALIVE_ARGS,
        tunnelPreview: [
          ...SSH_KEEPALIVE_ARGS,
          '-N',
          '-L',
          `127.0.0.1:${safePort}:127.0.0.1:${safePort}`,
          safeHost,
        ],
        gpuCheck,
        comfyUpPlan: upPlan,
      };
    } else if (backend === 'comfyui-local') {
      payload.endpoint = safeEndpoint;
    }
    return payload;
  }

  if (!outDir) {
    throw new Pilot2DError('Missing required --out <dir>', 2, 'USAGE_ERROR');
  }
  ensureDir(outDir);

  // Pre-validate output targets inside outDir to reject any leaf symlink overwrites
  for (let i = 0; i < candidateCount; i += 1) {
    resolveContainedPath(outDir, `candidate_${i}.png`, { mustExist: false, rejectSymlinkLeaf: true });
  }
  resolveContainedPath(outDir, 'contact-sheet.png', { mustExist: false, rejectSymlinkLeaf: true });
  resolveContainedPath(outDir, 'art-gen-report.json', { mustExist: false, rejectSymlinkLeaf: true });
  if (maskPngBuf) {
    resolveContainedPath(outDir, 'mask.png', { mustExist: false, rejectSymlinkLeaf: true });
    writeFileContained(outDir, 'mask.png', maskPngBuf);
  }

  const candidateRecords = [];
  const candidateImages = [];
  let aggregatePixelLock = null;

  const runLoopbackGeneration = async (activeEndpoint) => {
    const client = createComfyClient({ endpoint: activeEndpoint, timeoutMs, fetchImpl });
    const uploadedNames = {};
    if (loadedRefs.styleRef) {
      const u = await client.uploadImage(loadedRefs.styleRef.buf, loadedRefs.styleRef.basename);
      uploadedNames.styleRef = u.name;
    }
    if (loadedRefs.characterRef) {
      const u = await client.uploadImage(loadedRefs.characterRef.buf, loadedRefs.characterRef.basename);
      uploadedNames.characterRef = u.name;
    }
    if (loadedRefs.controlGuide) {
      const u = await client.uploadImage(loadedRefs.controlGuide.buf, loadedRefs.controlGuide.basename);
      uploadedNames.controlGuide = u.name;
    }
    if (baseImgForLock) {
      const baseBuf = encodePng(baseImgForLock);
      const u = await client.uploadImage(baseBuf, loadedRefs.baseImage.basename);
      uploadedNames.baseImage = u.name;
    }
    if (maskPngBuf) {
      const u = await client.uploadImage(maskPngBuf, 'mask.png');
      uploadedNames.maskImage = u.name;
    }

    for (let i = 0; i < candidateCount; i += 1) {
      const t0 = Date.now();
      const cSeed = (baseSeed + i) >>> 0;
      const graph = buildComfyWorkflowGraph(spec, uploadedNames, cSeed, {
        workflowOverride: parsedOverride,
        inpaintStrategy: effectiveInpaintStrategy,
      });
      const queued = await client.queuePrompt(graph, `pilot2d-${spec.assetId}`);
      const history = await client.pollHistory(queued.promptId, { timeoutMs, pollIntervalMs });
      const desc = extractFirstOutputImage(history);
      const dlBuf = await client.downloadOutputImage(desc);
      let img = decodePng(dlBuf);
      if (img.width !== width || img.height !== height) {
        img = resizeBilinear(img, width, height);
      }

      if (spec.mode === 'inpaint-variant' && baseImgForLock && maskRgba) {
        const lock = enforceInpaintPixelLock({
          baseRgba: baseImgForLock.data,
          generatedRgba: img.data,
          maskRgba,
          width,
          height,
        });
        img = { width, height, data: lock.rgba };
        aggregatePixelLock = aggregatePixelLock
          ? {
            preservedPixelRatio: Math.min(aggregatePixelLock.preservedPixelRatio, lock.preservedPixelRatio),
            maxUnmaskedDelta: Math.max(aggregatePixelLock.maxUnmaskedDelta, lock.maxUnmaskedDelta),
            passed: aggregatePixelLock.passed && lock.passed,
          }
          : {
            preservedPixelRatio: lock.preservedPixelRatio,
            maxUnmaskedDelta: lock.maxUnmaskedDelta,
            passed: lock.passed,
          };
      }

      const fileName = `candidate_${i}.png`;
      const outBuf = encodePng(img);
      writeFileContained(outDir, fileName, outBuf);
      const elapsedMs = Math.max(0, Date.now() - t0);
      candidateRecords.push({
        index: i,
        seed: cSeed,
        file: fileName,
        width: img.width,
        height: img.height,
        sha256: sha256Hex(outBuf),
        elapsedMs,
        promptId: queued.promptId,
      });
      candidateImages.push({ index: i, seed: cSeed, file: fileName, image: img });
    }
  };

  if (backend === 'mock') {
    for (let i = 0; i < candidateCount; i += 1) {
      const t0 = Date.now();
      const cSeed = (baseSeed + i) >>> 0;
      let img = generateMockCandidate({
        mode: spec.mode,
        width,
        height,
        seed: cSeed,
        candidateIndex: i,
        baseImage: baseImgForLock,
        maskRgba,
      });
      if (spec.mode === 'inpaint-variant' && baseImgForLock && maskRgba) {
        const lock = enforceInpaintPixelLock({
          baseRgba: baseImgForLock.data,
          generatedRgba: img.data,
          maskRgba,
          width,
          height,
        });
        img = { width, height, data: lock.rgba };
        aggregatePixelLock = aggregatePixelLock
          ? {
            preservedPixelRatio: Math.min(aggregatePixelLock.preservedPixelRatio, lock.preservedPixelRatio),
            maxUnmaskedDelta: Math.max(aggregatePixelLock.maxUnmaskedDelta, lock.maxUnmaskedDelta),
            passed: aggregatePixelLock.passed && lock.passed,
          }
          : {
            preservedPixelRatio: lock.preservedPixelRatio,
            maxUnmaskedDelta: lock.maxUnmaskedDelta,
            passed: lock.passed,
          };
      }
      const fileName = `candidate_${i}.png`;
      const outBuf = encodePng(img);
      writeFileContained(outDir, fileName, outBuf);
      const elapsedMs = Math.max(0, Date.now() - t0);
      candidateRecords.push({
        index: i,
        seed: cSeed,
        file: fileName,
        width: img.width,
        height: img.height,
        sha256: sha256Hex(outBuf),
        elapsedMs,
        promptId: `mock-${cSeed}-${i}`,
      });
      candidateImages.push({ index: i, seed: cSeed, file: fileName, image: img });
    }
  } else if (backend === 'comfyui-local') {
    await runLoopbackGeneration(safeEndpoint);
  } else if (backend === 'comfyui-remote') {
    const gpuCheck = checkGpuBusyImpl({
      host: safeHost,
      extraBusyProcesses: busyProcs,
      execFileImpl,
      dryRun: false,
    });
    if (gpuCheck.busy) {
      const err = new Pilot2DError(
        `REMOTE_GPU_BUSY: Refusing remote generation on "${safeHost}" while active processes are running: ${gpuCheck.activeProcesses.join(', ')}`,
        1,
        'REMOTE_GPU_BUSY',
      );
      err.activeProcesses = gpuCheck.activeProcesses;
      throw err;
    }
    const tunnel = await openTunnelImpl({
      host: safeHost,
      remotePort: safePort,
      localPort: 0,
    });
    try {
      await runLoopbackGeneration(tunnel.endpoint);
    } finally {
      await tunnel.close();
    }
  }

  // Compose candidate contact sheet
  composeCandidateContactSheet({
    assetId: spec.assetId,
    mode: spec.mode,
    candidates: candidateImages,
    selectedIndex: selectedCandidateIndex,
    outDir,
    outFile: 'contact-sheet.png',
  });

  // Optional prep chain into prepped/
  let prepResult;
  const shouldPrep = Boolean(prep || spec.postPrep?.enabled);
  if (shouldPrep) {
    const biblePath = artBiblePath
      ?? (spec.postPrep?.artBible ? resolveContainedPath(specBaseDir, spec.postPrep.artBible, { mustExist: true }) : null);
    if (!biblePath) {
      throw new Pilot2DError('--prep requires --art-bible <file> (or spec.postPrep.artBible)', 2, 'USAGE_ERROR');
    }
    const artBible = readJsonFileSafe(biblePath);
    const bibleVal = validateArtBible(artBible);
    if (!bibleVal.ok) {
      const err = new Pilot2DError(
        `Schema validation failed for art-bible (${bibleVal.errors.length} error(s))`,
        1,
        'VALIDATION_ERROR',
      );
      err.validationErrors = bibleVal.errors;
      throw err;
    }

    const effectiveMatte = matte ?? spec.postPrep?.matte ?? (spec.mode === 'portrait-cutout' ? 'none' : 'none');
    const effectiveKeyColor = keyColor ?? spec.postPrep?.keyColor;
    const effectiveNormalY = normalY ?? spec.postPrep?.normalY ?? artBible.normalMapDefaults.convention;
    const effectiveGodotTres = Boolean(godotTres || spec.postPrep?.godotTres);
    const effectiveResRoot = resRoot ?? spec.postPrep?.resRoot ?? 'res://assets/sprites';
    const effectiveDither = Boolean(dither || spec.postPrep?.dither);

    if (effectiveNormalY !== 'opengl' && effectiveNormalY !== 'directx') {
      throw new Pilot2DError(`Invalid --normal-y "${effectiveNormalY}". Expected "opengl" or "directx"`, 2, 'USAGE_ERROR');
    }

    const selectedImage = candidateImages[selectedCandidateIndex].image;
    const mated = applyMatte(selectedImage, effectiveMatte, {
      keyColor: effectiveKeyColor,
      edgeDilationPx: 3,
    });
    const calibrated = applyPaletteCalibration(mated.image, artBible, { dither: effectiveDither });
    const normal = generateNormalMap(calibrated.image, {
      convention: effectiveNormalY,
      sdfBevelPx: artBible.normalMapDefaults.sdfBevelPx,
      microReliefWeight: artBible.normalMapDefaults.microReliefWeight,
    });

    const stem = sanitizeFileStem(spec.assetId, 'asset');
    const diffuseRel = `prepped/${stem}.png`;
    const normalRel = `prepped/${stem}_n.png`;
    const tresRel = effectiveGodotTres ? `prepped/${stem}.tres` : null;

    resolveContainedPath(outDir, diffuseRel, { mustExist: false, rejectSymlinkLeaf: true });
    resolveContainedPath(outDir, normalRel, { mustExist: false, rejectSymlinkLeaf: true });
    if (tresRel) {
      resolveContainedPath(outDir, tresRel, { mustExist: false, rejectSymlinkLeaf: true });
    }
    writeFileContained(outDir, diffuseRel, encodePng(calibrated.image));
    writeFileContained(outDir, normalRel, encodePng(normal.image));
    if (tresRel) {
      const tresContent = formatCanvasTextureTres({
        diffuseResPath: buildResPath(effectiveResRoot, `${stem}.png`),
        normalResPath: buildResPath(effectiveResRoot, `${stem}_n.png`),
      });
      writeFileContained(outDir, tresRel, tresContent, 'utf8');
    }

    prepResult = {
      outputs: {
        diffuse: diffuseRel,
        normal: normalRel,
        ...(tresRel ? { tres: tresRel } : {}),
      },
      matte: mated.meta,
      palette: calibrated.meta,
      normal: normal.meta,
    };
  }

  const report = {
    $schema: ART_GEN_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    assetId: spec.assetId,
    mode: spec.mode,
    backend,
    modelProfile,
    resolution: { width, height },
    seed: baseSeed,
    candidateCount,
    selectedCandidateIndex,
    candidates: candidateRecords,
    ...(maskPngBuf ? { maskFile: 'mask.png' } : {}),
    contactSheetFile: 'contact-sheet.png',
    ...(aggregatePixelLock ? { pixelLockCheck: aggregatePixelLock } : {}),
    ...(prepResult ? { prepResult } : {}),
    verdict: aggregatePixelLock && !aggregatePixelLock.passed ? 'FAIL' : 'PASS',
    errors: aggregatePixelLock && !aggregatePixelLock.passed ? ['Pixel-lock invariant violated'] : [],
  };

  const reportVal = validateArtGenReport(report);
  if (!reportVal.ok) {
    const err = new Pilot2DError(
      `Internal error: generated art-gen-report failed validation (${reportVal.errors.length} error(s))`,
      2,
      'INTERNAL_ERROR',
    );
    err.validationErrors = reportVal.errors;
    throw err;
  }

  writeFileContained(outDir, 'art-gen-report.json', JSON.stringify(report, null, 2) + '\n', 'utf8');

  return {
    ok: report.verdict === 'PASS',
    reportFile: 'art-gen-report.json',
    report,
  };
}
