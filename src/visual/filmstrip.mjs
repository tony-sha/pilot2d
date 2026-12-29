import fs from 'node:fs';
import path from 'node:path';
import {
  ensureDir,
  Pilot2DError,
  resolveContainedPath,
  writeFileContained,
} from '../security/safe-io.mjs';
import {
  blitImage,
  createImage,
  decodePng,
  drawText,
  encodePng,
  fillRect,
  resizeBilinear,
  strokeRect,
} from '../imaging/png.mjs';

const PHASE_COLORS = Object.freeze({
  WINDUP: { bg: [184, 118, 18, 255], fg: [255, 248, 224, 255], border: [240, 178, 52, 255] },
  ACTIVE: { bg: [204, 48, 48, 255], fg: [255, 244, 244, 255], border: [255, 96, 92, 255] },
  RECOVERY: { bg: [24, 138, 134, 255], fg: [232, 255, 252, 255], border: [64, 204, 196, 255] },
  IDLE: { bg: [58, 66, 82, 255], fg: [224, 230, 242, 255], border: [108, 120, 144, 255] },
  NONE: { bg: [46, 52, 64, 255], fg: [206, 214, 228, 255], border: [86, 96, 116, 255] },
});

function getPhaseStyle(phase) {
  const key = String(phase ?? 'NONE').toUpperCase();
  return PHASE_COLORS[key] ?? PHASE_COLORS.NONE;
}

function isFiniteCoordPair(pair) {
  return (
    Array.isArray(pair) &&
    pair.length === 2 &&
    Number.isFinite(pair[0]) &&
    Number.isFinite(pair[1])
  );
}

function isFiniteRect4(rect) {
  return (
    Array.isArray(rect) &&
    rect.length === 4 &&
    Number.isFinite(rect[0]) &&
    Number.isFinite(rect[1]) &&
    Number.isFinite(rect[2]) &&
    Number.isFinite(rect[3]) &&
    rect[2] > 0 &&
    rect[3] > 0
  );
}

function clampInt(val, min, max) {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, Math.round(val)));
}

function isReasonableCoordPair(pair, srcW, srcH) {
  return (
    isFiniteCoordPair(pair) &&
    pair[0] >= -srcW * 0.5 &&
    pair[0] <= srcW * 1.5 &&
    pair[1] >= -srcH * 0.5 &&
    pair[1] <= srcH * 1.5
  );
}

function cropRegion(img, cropX, cropY, cropW, cropH) {
  if (cropX === 0 && cropY === 0 && cropW === img.width && cropH === img.height) {
    return img;
  }
  const out = createImage(cropW, cropH, [0, 0, 0, 0]);
  for (let y = 0; y < cropH; y += 1) {
    const sy = cropY + y;
    if (sy < 0 || sy >= img.height) continue;
    const srcRow = (sy * img.width + cropX) * 4;
    const dstRow = y * cropW * 4;
    const copyCols = Math.min(cropW, img.width - cropX);
    if (copyCols <= 0) continue;
    out.data.set(img.data.subarray(srcRow, srcRow + copyCols * 4), dstRow);
  }
  return out;
}

/**
 * Compute a single stable shared camera crop box across all filmstrip frames.
 * - `cropMode: 'actor'` (default when telemetry has actor bounds or centroid):
 *   encloses the actor's full motion envelope + hitboxes + margin, excludes top HUD bars,
 *   targets hero height ~35-50% of cropped viewport height, and keeps clean aspect ratio.
 * - `cropMode: 'full'`: uses the full source frame with exact aspect ratio preservation.
 */
function computeSharedCropBox({ loaded, requestedCropMode }) {
  const srcW = Math.max(1, loaded[0].img.width);
  const srcH = Math.max(1, loaded[0].img.height);
  const fullBox = { cropMode: 'full', cropX: 0, cropY: 0, cropW: srcW, cropH: srcH };

  if (requestedCropMode === 'full') {
    return fullBox;
  }

  let envX0 = Infinity;
  let envY0 = Infinity;
  let envX1 = -Infinity;
  let envY1 = -Infinity;
  let hasActor = false;
  let estActorH = 0;

  for (const { meta } of loaded) {
    if (isFiniteRect4(meta.actorBounds)) {
      const [ax, ay, aw, ah] = meta.actorBounds;
      if (aw <= srcW * 1.5 && ah <= srcH * 1.5 && ax >= -srcW && ay >= -srcH) {
        hasActor = true;
        envX0 = Math.min(envX0, ax);
        envY0 = Math.min(envY0, ay);
        envX1 = Math.max(envX1, ax + aw);
        envY1 = Math.max(envY1, ay + ah);
        estActorH = Math.max(estActorH, ah);
      }
    } else if (isReasonableCoordPair(meta.centroid, srcW, srcH)) {
      const [cx, cy] = meta.centroid;
      hasActor = true;
      // Estimate upright hero bounding box around centroid (head above, feet below)
      const h = Math.max(48, Math.round(srcH * 0.30));
      const w = Math.max(40, Math.round(h * 0.65));
      envX0 = Math.min(envX0, cx - w * 0.55);
      envY0 = Math.min(envY0, cy - h * 0.55);
      envX1 = Math.max(envX1, cx + w * 0.65);
      envY1 = Math.max(envY1, cy + h * 0.55);
      estActorH = Math.max(estActorH, h);
    }

    const hbs = (Array.isArray(meta.hitboxRects) ? meta.hitboxRects : []).filter(isFiniteRect4);
    for (const [hx, hy, hw, hh] of hbs) {
      if (hw > srcW * 1.5 || hh > srcH * 1.5 || hx < -srcW || hy < -srcH) continue;
      if (hasActor || requestedCropMode === 'actor') {
        envX0 = Math.min(envX0, hx);
        envY0 = Math.min(envY0, hy);
        envX1 = Math.max(envX1, hx + hw);
        envY1 = Math.max(envY1, hy + hh);
      }
    }
  }

  if (!hasActor || !Number.isFinite(envX0) || !Number.isFinite(envY0)) {
    return fullBox;
  }

  // Clamp envelope roughly to frame bounds before adding margin
  envX0 = Math.max(0, Math.min(srcW - 1, envX0));
  envY0 = Math.max(0, Math.min(srcH - 1, envY0));
  envX1 = Math.max(envX0 + 1, Math.min(srcW, envX1));
  envY1 = Math.max(envY0 + 1, Math.min(srcH, envY1));

  const envW = envX1 - envX0;
  const envH = envY1 - envY0;
  const padX = Math.max(24, Math.round(envW * 0.28));
  const padYTop = Math.max(24, Math.round(envH * 0.30));
  const padYBot = Math.max(20, Math.round(envH * 0.24));

  let cropX0 = envX0 - padX;
  let cropY0 = envY0 - padYTop;
  let cropX1 = envX1 + padX;
  let cropY1 = envY1 + padYBot;

  // Exclude typical top HUD bar strip when actor is clearly below it
  const hudGuardY = srcH >= 360 ? Math.round(srcH * 0.095) : 0;
  if (hudGuardY > 0 && envY0 > hudGuardY + 12 && cropY0 < hudGuardY) {
    cropY0 = hudGuardY;
  }

  let targetW = Math.max(64, cropX1 - cropX0);
  let targetH = Math.max(48, cropY1 - cropY0);

  // Target hero height ~35-50% of cropped tile height (never zoom tighter than 2.0x actorH)
  if (estActorH > 0) {
    const minCropHForActor = Math.round(estActorH * 2.05);
    const maxCropHForActor = Math.round(estActorH * 2.85);
    if (targetH < minCropHForActor) targetH = minCropHForActor;
    if (targetH > maxCropHForActor && envH <= maxCropHForActor * 0.92) {
      targetH = maxCropHForActor;
    }
  }

  // Enforce clean 16:10 (1.6) aspect ratio while containing full motion envelope
  const targetAspect = 1.6;
  if (targetW / targetH < targetAspect) {
    targetW = targetH * targetAspect;
  } else {
    targetH = targetW / targetAspect;
  }

  // Clamp cleanly inside available [0..srcW, hudGuardY..srcH]
  const usableMinY = envY0 > hudGuardY + 12 ? hudGuardY : 0;
  const maxAvailH = Math.max(1, srcH - usableMinY);
  let cropW = Math.min(srcW, Math.round(targetW));
  let cropH = Math.min(maxAvailH, Math.round(targetH));

  // If width/height hit source bounds, preserve 16:10 if possible without clipping envelope
  if (cropW >= srcW && cropH > Math.round(srcW / targetAspect) && envH <= Math.round(srcW / targetAspect)) {
    cropH = Math.min(maxAvailH, Math.round(srcW / targetAspect));
  }

  const cx = (envX0 + envX1) * 0.5;
  const cy = (envY0 + envY1) * 0.5;
  const cropX = clampInt(cx - cropW * 0.5, 0, Math.max(0, srcW - cropW));
  const cropY = clampInt(cy - cropH * 0.5, usableMinY, Math.max(usableMinY, srcH - cropH));

  return {
    cropMode: 'actor',
    cropX,
    cropY,
    cropW: Math.max(1, Math.min(srcW - cropX, cropW)),
    cropH: Math.max(1, Math.min(srcH - cropY, cropH)),
  };
}

function drawFootTick(image, cx, footY, color) {
  if (!Number.isFinite(cx) || !Number.isFinite(footY)) return;
  const ix = clampInt(cx, 0, Math.max(0, image.width - 1));
  const iy = clampInt(footY, 0, Math.max(0, image.height - 1));
  const half = 5;
  const hX0 = Math.max(0, ix - half);
  const hX1 = Math.min(image.width, ix + half + 1);
  if (hX1 > hX0) fillRect(image, hX0, iy, hX1 - hX0, 1, color);
  const vY0 = Math.max(0, iy - 4);
  const vY1 = Math.min(image.height, iy + 2);
  if (vY1 > vY0) fillRect(image, ix, vY0, 1, vY1 - vY0, color);
}

/**
 * Compose an annotated high-density Action Filmstrip PNG (`action-filmstrip.png`)
 * and structured `<id>-filmstrip.json` metadata sidecar from sampled frame PNGs.
 */
export function composeFilmstrip({ filmstrip, framesDir, outDir }) {
  if (!filmstrip || typeof filmstrip !== 'object') {
    throw new Pilot2DError('Filmstrip entry must be an object', 2, 'INVALID_FILMSTRIP');
  }
  const safeId = String(filmstrip.id ?? 'filmstrip').replaceAll(/[^A-Za-z0-9._-]/g, '_');
  const outputRel = String(filmstrip.output ?? 'action-filmstrip.png');
  const reportRel = `${safeId}-filmstrip.json`;
  const annotate = filmstrip.annotate !== false;
  const requestedCropMode = filmstrip.cropMode === 'full' ? 'full' : 'actor';
  const rawFrames = Array.isArray(filmstrip.frames) ? filmstrip.frames : [];

  if (rawFrames.length === 0) {
    throw new Pilot2DError(`Filmstrip "${safeId}" contains 0 sampled frames`, 2, 'FILMSTRIP_EMPTY');
  }

  ensureDir(outDir);
  resolveContainedPath(outDir, outputRel, { mustExist: false, rejectSymlinkLeaf: true });
  resolveContainedPath(outDir, reportRel, { mustExist: false, rejectSymlinkLeaf: true });

  const loaded = rawFrames.map((fr) => {
    const abs = resolveContainedPath(framesDir, fr.file, { mustExist: true, rejectSymlinkLeaf: true });
    const img = decodePng(fs.readFileSync(abs));
    return { meta: fr, img };
  });

  const crop = computeSharedCropBox({ loaded, requestedCropMode });
  const cols = loaded.length <= 6 ? loaded.length : Math.min(6, Math.ceil(loaded.length / Math.ceil(loaded.length / 6)));
  const rows = Math.ceil(loaded.length / cols);

  // Exact aspect-ratio preserving tile sizing (0.0% vertical stretch)
  const cellW = 288;
  const cellImgH = Math.max(64, Math.round(cellW * (crop.cropH / crop.cropW)));
  const cellHeaderH = 22;
  const cellHudH = 44;
  const cellTotalH = cellHeaderH + cellImgH + cellHudH;
  const gap = 10;
  const headerH = 54;
  const canvasW = Math.max(660, gap + cols * (cellW + gap));
  const canvasH = headerH + gap + rows * (cellTotalH + gap);

  const sheet = createImage(canvasW, canvasH, [14, 17, 23, 255]);
  fillRect(sheet, 0, 0, canvasW, headerH, [10, 12, 17, 255]);

  const firstF = loaded[0].meta.frame;
  const lastF = loaded[loaded.length - 1].meta.frame;
  const title = `ACTION FILMSTRIP: ${safeId.toUpperCase()} (${loaded.length}F | F${String(firstF).padStart(3, '0')}-F${String(lastF).padStart(3, '0')} | ${crop.cropMode.toUpperCase()})`;
  drawText(sheet, title.slice(0, 72), gap, 14, [238, 242, 248, 255], 2);

  // Phase legend pills in header
  let legendX = gap;
  for (const label of ['WINDUP', 'ACTIVE', 'RECOVERY', 'IDLE']) {
    const st = getPhaseStyle(label);
    const pillW = label.length * 6 + 12;
    fillRect(sheet, legendX, 34, pillW, 13, st.bg);
    drawText(sheet, label, legendX + 6, 37, st.fg, 1);
    legendX += pillW + 8;
  }

  const reportFrames = [];
  let prevCentroid = null;

  for (let i = 0; i < loaded.length; i += 1) {
    const { meta, img } = loaded[i];
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = gap + col * (cellW + gap);
    const y = headerH + gap + row * (cellTotalH + gap);
    const imgY = y + cellHeaderH;

    const phase = String(meta.phase ?? 'NONE').toUpperCase();
    const st = getPhaseStyle(phase);
    const scaleX = cellW / Math.max(1, crop.cropW);
    const scaleY = cellImgH / Math.max(1, crop.cropH);

    // Card surface
    fillRect(sheet, x, y, cellW, cellTotalH, [22, 26, 34, 255]);

    // Dedicated top header bar OUTSIDE gameplay viewport (zero collision with HUD!)
    fillRect(sheet, x, y, cellW, cellHeaderH, [16, 19, 27, 255]);
    const frameNum = Number.isFinite(Number(meta.frame)) ? Math.max(0, Math.round(Number(meta.frame))) : i;
    const frameTag = `F${String(frameNum).padStart(3, '0')}`;
    drawText(sheet, frameTag, x + 7, y + 7, [240, 244, 250, 255], 1);
    const frameTagEnd = x + 7 + frameTag.length * 6;
    const pillPad = 12;
    const rightMargin = 5;
    const maxPillW = Math.max(24, (x + cellW - rightMargin) - (frameTagEnd + 8));
    const maxPhaseChars = Math.max(1, Math.floor((maxPillW - pillPad) / 6));
    const phaseLabel = phase.length > maxPhaseChars
      ? (maxPhaseChars >= 3 ? `${phase.slice(0, maxPhaseChars - 1)}.` : phase.slice(0, maxPhaseChars))
      : phase;
    const pillW = Math.min(maxPillW, Math.max(46, phaseLabel.length * 6 + pillPad));
    const pillX = x + cellW - pillW - rightMargin;
    fillRect(sheet, pillX, y + 4, pillW, 14, st.bg);
    strokeRect(sheet, pillX, y + 4, pillW, 14, st.border, 1);
    const textX = pillX + Math.max(4, Math.floor((pillW - phaseLabel.length * 6) / 2));
    drawText(sheet, phaseLabel, textX, y + 7, st.fg, 1);

    // Exact-aspect cropped gameplay image
    const cropped = cropRegion(img, crop.cropX, crop.cropY, crop.cropW, crop.cropH);
    const thumb = resizeBilinear(cropped, cellW, cellImgH);
    blitImage(sheet, thumb, x, imgY);

    let deltaX = 0;
    let deltaY = 0;
    const validCentroid = isFiniteCoordPair(meta.centroid);
    if (validCentroid) {
      if (prevCentroid !== null) {
        deltaX = meta.centroid[0] - prevCentroid[0];
        deltaY = meta.centroid[1] - prevCentroid[1];
      }
      prevCentroid = [meta.centroid[0], meta.centroid[1]];
    }

    const validHitboxes = (Array.isArray(meta.hitboxRects) ? meta.hitboxRects : []).filter(isFiniteRect4);

    if (annotate) {
      // Crisp 1px translucent hitbox contours (never burying the hero)
      for (const rect of validHitboxes) {
        const rawBx = (rect[0] - crop.cropX) * scaleX;
        const rawBy = (rect[1] - crop.cropY) * scaleY;
        const rawBw = rect[2] * scaleX;
        const rawBh = rect[3] * scaleY;
        if (!Number.isFinite(rawBx) || !Number.isFinite(rawBy) || !Number.isFinite(rawBw) || !Number.isFinite(rawBh)) {
          continue;
        }
        const bx = x + Math.round(rawBx);
        const by = imgY + Math.round(rawBy);
        const bw = Math.max(4, Math.round(rawBw));
        const bh = Math.max(4, Math.round(rawBh));
        const cx0 = Math.max(x, bx);
        const cy0 = Math.max(imgY, by);
        const cx1 = Math.min(x + cellW, bx + bw);
        const cy1 = Math.min(imgY + cellImgH, by + bh);
        if (cx1 > cx0 && cy1 > cy0) {
          fillRect(sheet, cx0, cy0, cx1 - cx0, cy1 - cy0, [255, 64, 64, 34]);
          strokeRect(sheet, cx0, cy0, cx1 - cx0, cy1 - cy0, [255, 96, 92, 220], 1);
        }
      }

      // Subtle bottom foot-anchor tick instead of chest crosshair
      if (isReasonableCoordPair(meta.centroid, img.width, img.height)) {
        const footAnchorY = isFiniteRect4(meta.actorBounds)
          ? meta.actorBounds[1] + meta.actorBounds[3]
          : meta.centroid[1] + Math.round(img.height * 0.16);
        const px = clampInt(x + (meta.centroid[0] - crop.cropX) * scaleX, x + 4, x + cellW - 5);
        const py = clampInt(imgY + (footAnchorY - crop.cropY) * scaleY, imgY + 4, imgY + cellImgH - 3);
        drawFootTick(sheet, px, py, [255, 220, 72, 225]);
      }
    }

    // Dedicated bottom footer bar BELOW gameplay image
    const hudY = imgY + cellImgH;
    fillRect(sheet, x, hudY, cellW, cellHudH, [18, 21, 29, 255]);
    const clipLabel = String(meta.clip ?? meta.state ?? 'none').slice(0, 22);
    const stateLabel = String(meta.state ?? 'idle').slice(0, 14);
    drawText(sheet, `CLIP:${clipLabel}`, x + 7, hudY + 7, [236, 240, 248, 255], 1);
    const hbCount = validHitboxes.length;
    const dStr = validCentroid ? `DX:${deltaX.toFixed(1)} DY:${deltaY.toFixed(1)}` : 'DX:0 DY:0';
    drawText(sheet, `ST:${stateLabel}  ${dStr} HB:${hbCount}`.slice(0, 44), x + 7, hudY + 24, [168, 178, 196, 255], 1);

    strokeRect(sheet, x, y, cellW, cellTotalH, st.border, 1);

    reportFrames.push({
      frame: frameNum,
      file: meta.file,
      state: meta.state ?? null,
      clip: meta.clip ?? null,
      phase,
      hitboxCount: hbCount,
      hitboxRects: validHitboxes,
      centroid: validCentroid ? meta.centroid : null,
      centroidDelta: [Number(deltaX.toFixed(2)), Number(deltaY.toFixed(2))],
    });
  }

  const pngBuf = encodePng(sheet);
  writeFileContained(outDir, outputRel, pngBuf);

  const reportPayload = {
    id: safeId,
    output: outputRel,
    reportFile: reportRel,
    checkpointId: filmstrip.checkpointId ?? null,
    annotated: annotate,
    cropMode: crop.cropMode,
    cropRect: [crop.cropX, crop.cropY, crop.cropW, crop.cropH],
    tileSize: [cellW, cellImgH],
    frameCount: reportFrames.length,
    canvasSize: [canvasW, canvasH],
    frames: reportFrames,
  };
  writeFileContained(outDir, reportRel, JSON.stringify(reportPayload, null, 2) + '\n', 'utf8');

  return {
    id: safeId,
    output: outputRel,
    reportFile: reportRel,
    checkpointId: filmstrip.checkpointId ?? null,
    annotated: annotate,
    cropMode: crop.cropMode,
    cropRect: [crop.cropX, crop.cropY, crop.cropW, crop.cropH],
    tileSize: [cellW, cellImgH],
    frameCount: reportFrames.length,
    frames: rawFrames,
    pngBuffer: pngBuf,
  };
}

/**
 * Compose all filmstrips present on a telemetry object, returning sanitized metadata + PNG buffers.
 */
export function composeAllFilmstrips({ telemetry, framesDir, outDir, replay = null }) {
  const specs = Array.isArray(telemetry?.filmstrips) ? telemetry.filmstrips : [];
  if (specs.length === 0) return [];

  const replayAnnotateById = new Map();
  if (Array.isArray(replay?.filmstrips)) {
    for (const r of replay.filmstrips) {
      if (r?.id) replayAnnotateById.set(r.id, r.annotate !== false);
    }
  }
  if (Array.isArray(replay?.checkpoints)) {
    for (const cp of replay.checkpoints) {
      if (Array.isArray(cp?.filmstrips)) {
        for (const r of cp.filmstrips) {
          if (r?.id) replayAnnotateById.set(r.id, r.annotate !== false);
        }
      }
    }
  }

  const results = [];
  for (const spec of specs) {
    if (!Array.isArray(spec.frames) || spec.frames.length === 0) continue;
    const annotate = spec.annotate !== undefined
      ? Boolean(spec.annotate)
      : (replayAnnotateById.has(spec.id) ? replayAnnotateById.get(spec.id) : true);
    results.push(
      composeFilmstrip({
        filmstrip: { ...spec, annotate },
        framesDir,
        outDir,
      }),
    );
  }
  return results;
}
