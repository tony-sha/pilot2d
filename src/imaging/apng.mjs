import zlib from 'node:zlib';
import { Pilot2DError } from '../security/safe-io.mjs';
import { createImage, drawLine, drawText, fillRect, strokeRect } from './png.mjs';

export const APNG_MAX_FRAMES = 240;
export const APNG_MAX_DIM = 4096;
export const APNG_MAX_DELAY_MS = 60_000;

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeScanlines(rgbaData, width, height) {
  const rowBytes = width * 4;
  const raw = Buffer.alloc(height * (1 + rowBytes));
  for (let y = 0; y < height; y += 1) {
    const dstStart = y * (1 + rowBytes);
    raw[dstStart] = 0; // filter type None
    const srcStart = y * rowBytes;
    raw.set(rgbaData.subarray(srcStart, srcStart + rowBytes), dstStart + 1);
  }
  return zlib.deflateSync(raw, { level: 6 });
}

function validateDisposeOp(val, label) {
  if (!Number.isInteger(val) || val < 0 || val > 2) {
    throw new Pilot2DError(
      `Invalid APNG ${label}: expected integer 0, 1, or 2`,
      2,
      'INVALID_APNG_OPTION',
    );
  }
  return val;
}

function validateBlendOp(val, label) {
  if (!Number.isInteger(val) || val < 0 || val > 1) {
    throw new Pilot2DError(
      `Invalid APNG ${label}: expected integer 0 or 1`,
      2,
      'INVALID_APNG_OPTION',
    );
  }
  return val;
}

function makeFctlChunk(seq, width, height, delayMs, disposeOp, blendOp) {
  const buf = Buffer.alloc(26);
  const delayNum = Math.max(1, Math.min(65535, Math.round(delayMs)));
  buf.writeUInt32BE(seq >>> 0, 0);
  buf.writeUInt32BE(width, 4);
  buf.writeUInt32BE(height, 8);
  buf.writeUInt32BE(0, 12); // x_offset
  buf.writeUInt32BE(0, 16); // y_offset
  buf.writeUInt16BE(delayNum, 20);
  buf.writeUInt16BE(1000, 22); // delay_den = 1000 -> milliseconds
  buf[24] = disposeOp;
  buf[25] = blendOp;
  return makeChunk('fcTL', buf);
}

function unwrapFrameEntry(entry, idx, defaultDelayMs, defaultDisposeOp, defaultBlendOp) {
  if (!entry || typeof entry !== 'object') {
    throw new Pilot2DError(`APNG frame[${idx}] must be an image object or { image, delayMs }`, 2, 'APNG_INVALID_FRAME');
  }
  const img = entry.image && typeof entry.image === 'object' ? entry.image : entry;
  const delayMs = entry.delayMs !== undefined ? entry.delayMs : defaultDelayMs;
  const disposeOp = entry.disposeOp !== undefined
    ? validateDisposeOp(entry.disposeOp, `frame[${idx}].disposeOp`)
    : defaultDisposeOp;
  const blendOp = entry.blendOp !== undefined
    ? validateBlendOp(entry.blendOp, `frame[${idx}].blendOp`)
    : defaultBlendOp;
  if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs <= 0 || delayMs > APNG_MAX_DELAY_MS) {
    throw new Pilot2DError(
      `APNG frame[${idx}] delayMs must be finite in (0, ${APNG_MAX_DELAY_MS}]`,
      2,
      'APNG_INVALID_DELAY',
    );
  }
  if (!img || !Number.isInteger(img.width) || !Number.isInteger(img.height) || img.width < 1 || img.height < 1) {
    throw new Pilot2DError(`APNG frame[${idx}] has invalid dimensions`, 2, 'APNG_INVALID_FRAME');
  }
  if (!img.data || typeof img.data.length !== 'number') {
    throw new Pilot2DError(`APNG frame[${idx}] is missing RGBA8 pixel data`, 2, 'APNG_INVALID_FRAME');
  }
  return { img, delayMs, disposeOp, blendOp };
}

/**
 * Encode an array of RGBA8 frames into a spec-compliant animated PNG (APNG) Buffer
 * using Node's built-in `node:zlib` only (zero runtime dependencies).
 */
export function encodeApng(
  frames,
  { width, height, defaultDelayMs = 110, loops = 0, disposeOp = 1, blendOp = 0 } = {},
) {
  if (!Array.isArray(frames) || frames.length < 1 || frames.length > APNG_MAX_FRAMES) {
    throw new Pilot2DError(
      `APNG frames length must be in [1, ${APNG_MAX_FRAMES}]`,
      2,
      'APNG_FRAME_LIMIT',
    );
  }
  if (
    typeof defaultDelayMs !== 'number' ||
    !Number.isFinite(defaultDelayMs) ||
    defaultDelayMs <= 0 ||
    defaultDelayMs > APNG_MAX_DELAY_MS
  ) {
    throw new Pilot2DError(
      `APNG defaultDelayMs must be finite in (0, ${APNG_MAX_DELAY_MS}]`,
      2,
      'APNG_INVALID_DELAY',
    );
  }
  if (!Number.isInteger(loops) || loops < 0 || loops > 0x7fffffff) {
    throw new Pilot2DError('APNG loops must be a non-negative integer', 2, 'APNG_INVALID_LOOPS');
  }
  const safeDisposeOp = validateDisposeOp(disposeOp, 'disposeOp');
  const safeBlendOp = validateBlendOp(blendOp, 'blendOp');

  const first = unwrapFrameEntry(frames[0], 0, defaultDelayMs, safeDisposeOp, safeBlendOp);
  const targetW = width !== undefined ? width : first.img.width;
  const targetH = height !== undefined ? height : first.img.height;
  if (
    !Number.isInteger(targetW) ||
    !Number.isInteger(targetH) ||
    targetW < 1 ||
    targetH < 1 ||
    targetW > APNG_MAX_DIM ||
    targetH > APNG_MAX_DIM
  ) {
    throw new Pilot2DError(
      `APNG dimensions must be integers in [1, ${APNG_MAX_DIM}]`,
      2,
      'APNG_DIM_LIMIT',
    );
  }

  const expectedBytes = targetW * targetH * 4;
  const normalized = frames.map((entry, idx) => {
    const u = unwrapFrameEntry(entry, idx, defaultDelayMs, safeDisposeOp, safeBlendOp);
    if (u.img.width !== targetW || u.img.height !== targetH || u.img.data.length !== expectedBytes) {
      throw new Pilot2DError(
        `APNG frame[${idx}] size (${u.img.width}x${u.img.height}, ${u.img.data.length}B) does not match canvas (${targetW}x${targetH}, ${expectedBytes}B)`,
        2,
        'APNG_FRAME_SIZE_MISMATCH',
      );
    }
    return u;
  });

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(targetW, 0);
  ihdr.writeUInt32BE(targetH, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression deflate
  ihdr[11] = 0; // filter adaptive
  ihdr[12] = 0; // interlace none

  const actl = Buffer.alloc(8);
  actl.writeUInt32BE(normalized.length, 0);
  actl.writeUInt32BE(loops >>> 0, 4);

  const chunks = [
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('acTL', actl),
  ];

  let seq = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const { img, delayMs, disposeOp: frameDispose, blendOp: frameBlend } = normalized[i];
    chunks.push(makeFctlChunk(seq, targetW, targetH, delayMs, frameDispose, frameBlend));
    seq += 1;
    const deflated = encodeScanlines(img.data, targetW, targetH);
    if (i === 0) {
      chunks.push(makeChunk('IDAT', deflated));
    } else {
      const seqBuf = Buffer.alloc(4);
      seqBuf.writeUInt32BE(seq >>> 0, 0);
      seq += 1;
      chunks.push(makeChunk('fdAT', Buffer.concat([seqBuf, deflated])));
    }
  }

  chunks.push(makeChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function measureBottomAnchorX(img) {
  const { width, height, data } = img;
  let minY = height;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      if (data[rowOff + x * 4 + 3] >= 120) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxY < minY) return { anchorX: width * 0.5, footY: Math.round(height * 0.9) };
  const bandStart = Math.floor(minY + (maxY - minY) * 0.82);
  let sumX = 0;
  let count = 0;
  for (let y = bandStart; y <= maxY; y += 1) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      if (data[rowOff + x * 4 + 3] >= 120) {
        sumX += x + 0.5;
        count += 1;
      }
    }
  }
  return {
    anchorX: count > 0 ? sumX / count : width * 0.5,
    footY: maxY,
  };
}

function blitAspectFit(dst, src, boxX, boxY, boxW, boxH, floorScreenY, footY = null) {
  const usableH = Math.max(1, floorScreenY - boxY - 8);
  const footRows = footY !== null ? Math.max(1, footY) : Math.max(1, Math.round(src.height * 0.91));
  const scale = Math.min(boxW / Math.max(1, src.width), usableH / footRows, boxH / Math.max(1, src.height));
  const drawW = Math.max(1, Math.round(src.width * scale));
  const drawH = Math.max(1, Math.round(src.height * scale));
  const ox = boxX + Math.floor((boxW - drawW) / 2);
  // Pin actual opaque boots strictly onto the floor line inside the card
  const targetFootOffset = Math.round(footRows * scale);
  const oy = Math.min(boxY + boxH - drawH, Math.max(boxY, floorScreenY - targetFootOffset));
  const xRatio = src.width / drawW;
  const yRatio = src.height / drawH;

  for (let dy = 0; dy < drawH; dy += 1) {
    const sy = Math.min(src.height - 1, Math.floor(dy * yRatio));
    const py = oy + dy;
    if (py < boxY || py >= boxY + boxH) continue;
    for (let dx = 0; dx < drawW; dx += 1) {
      const sx = Math.min(src.width - 1, Math.floor(dx * xRatio));
      const px = ox + dx;
      if (px < boxX || px >= boxX + boxW) continue;
      const si = (sy * src.width + sx) * 4;
      const sa = src.data[si + 3] / 255;
      if (sa <= 0) continue;
      const di = (py * dst.width + px) * 4;
      const da = dst.data[di + 3] / 255;
      const outA = sa + da * (1 - sa);
      if (outA <= 0) continue;
      dst.data[di] = Math.round((src.data[si] * sa + dst.data[di] * da * (1 - sa)) / outA);
      dst.data[di + 1] = Math.round((src.data[si + 1] * sa + dst.data[di + 1] * da * (1 - sa)) / outA);
      dst.data[di + 2] = Math.round((src.data[si + 2] * sa + dst.data[di + 2] * da * (1 - sa)) / outA);
      dst.data[di + 3] = Math.round(outA * 255);
    }
  }
  return { ox, oy, drawW, drawH };
}

function drawDashedVertical(img, x, y0, y1, color, dashLen = 6, gapLen = 4) {
  const ix = Math.round(x);
  for (let y = y0; y <= y1; y += 1) {
    if (((y - y0) % (dashLen + gapLen)) < dashLen) {
      drawLine(img, ix, y, ix, y, color);
    }
  }
}

/**
 * Compose a crisp looping side-by-side Before vs After animated PNG (equal twin stage cards,
 * zero 3-column gap, vertical anchor guide line, synchronized frame timing).
 */
export function composeBeforeAfterApng({
  beforeFrames,
  afterFrames,
  frameDelayMs = 130,
  title = 'PILOT2D BEFORE / AFTER',
  subtitle = 'TIGHT-BBOX JITTER VS PRESERVE-CELL + DELTA SMEAR',
  beforeLabel = 'BEFORE: TIGHT-BBOX',
  afterLabel = 'AFTER: PRESERVE-CELL + SMEAR',
  bgColor = [13, 17, 23, 255],
} = {}) {
  if (!Array.isArray(beforeFrames) || beforeFrames.length === 0) {
    throw new Pilot2DError('beforeFrames must be a non-empty array of RGBA images', 2, 'APNG_FRAME_LIMIT');
  }
  if (!Array.isArray(afterFrames) || afterFrames.length === 0) {
    throw new Pilot2DError('afterFrames must be a non-empty array of RGBA images', 2, 'APNG_FRAME_LIMIT');
  }
  const totalFrames = Math.max(beforeFrames.length, afterFrames.length);
  if (totalFrames > APNG_MAX_FRAMES) {
    throw new Pilot2DError(`Combined APNG frame count (${totalFrames}) exceeds ${APNG_MAX_FRAMES}`, 2, 'APNG_FRAME_LIMIT');
  }

  const pad = 18;
  const headerH = 56;
  const stageHeaderH = 30;
  const stageW = 304;
  const stageH = 264;
  const footerH = 28;
  const canvasW = pad * 3 + stageW * 2;
  const canvasH = headerH + pad + stageHeaderH + stageH + footerH;
  const leftX = pad;
  const rightX = pad * 2 + stageW;
  const stageY = headerH + pad + stageHeaderH;
  const floorScreenY = stageY + Math.round(stageH * 0.89);

  const baseBefore = measureBottomAnchorX(beforeFrames[0]);
  const baseAfter = measureBottomAnchorX(afterFrames[0]);

  const frames = [];
  for (let i = 0; i < totalFrames; i += 1) {
    const bf = beforeFrames[i % beforeFrames.length];
    const af = afterFrames[i % afterFrames.length];
    const canvas = createImage(canvasW, canvasH, bgColor);

    // Header bar
    fillRect(canvas, 0, 0, canvasW, headerH, [10, 12, 18, 255]);
    fillRect(canvas, 0, headerH - 2, canvasW, 2, [68, 178, 232, 255]);
    drawText(canvas, String(title).slice(0, 48), pad, 13, [238, 242, 250, 255], 2);
    drawText(canvas, String(subtitle).slice(0, 88), pad, 36, [148, 163, 184, 255], 1);

    // Twin equal stage headers
    fillRect(canvas, leftX, headerH + pad, stageW, stageHeaderH, [62, 22, 26, 255]);
    strokeRect(canvas, leftX, headerH + pad, stageW, stageHeaderH, [238, 86, 86, 255], 1);
    drawText(canvas, String(beforeLabel).slice(0, 40), leftX + 10, headerH + pad + 11, [255, 180, 180, 255], 1);

    fillRect(canvas, rightX, headerH + pad, stageW, stageHeaderH, [18, 52, 34, 255]);
    strokeRect(canvas, rightX, headerH + pad, stageW, stageHeaderH, [78, 212, 124, 255], 1);
    drawText(canvas, String(afterLabel).slice(0, 40), rightX + 10, headerH + pad + 11, [148, 245, 172, 255], 1);

    // Equal stage backgrounds
    fillRect(canvas, leftX, stageY, stageW, stageH, [20, 24, 34, 255]);
    fillRect(canvas, rightX, stageY, stageW, stageH, [20, 24, 34, 255]);

    // Ground floor lines
    fillRect(canvas, leftX + 12, floorScreenY, stageW - 24, 1, [82, 94, 118, 255]);
    fillRect(canvas, rightX + 12, floorScreenY, stageW - 24, 1, [82, 94, 118, 255]);

    // Blit frames with exact aspect fit pinned cleanly by actual boot row
    const bFoot = measureBottomAnchorX(bf).footY;
    const aFoot = measureBottomAnchorX(af).footY;
    const bRect = blitAspectFit(canvas, bf, leftX, stageY, stageW, stageH, floorScreenY, bFoot);
    const aRect = blitAspectFit(canvas, af, rightX, stageY, stageW, stageH, floorScreenY, aFoot);

    // Vertical baseline anchor guides (aligned to frame 0 boot band)
    const bGuideX = bRect.ox + Math.round((baseBefore.anchorX / Math.max(1, bf.width)) * bRect.drawW);
    const aGuideX = aRect.ox + Math.round((baseAfter.anchorX / Math.max(1, af.width)) * aRect.drawW);
    drawDashedVertical(canvas, bGuideX, stageY + 14, floorScreenY, [238, 86, 86, 170]);
    drawDashedVertical(canvas, aGuideX, stageY + 14, floorScreenY, [78, 212, 124, 175]);

    // Stage borders
    strokeRect(canvas, leftX, stageY, stageW, stageH, [56, 66, 86, 255], 1);
    strokeRect(canvas, rightX, stageY, stageW, stageH, [56, 66, 86, 255], 1);

    // Subtle footer frame counter
    const bIdx = i % beforeFrames.length;
    const aIdx = i % afterFrames.length;
    const fy = canvasH - footerH;
    fillRect(canvas, 0, fy, canvasW, footerH, [10, 12, 18, 255]);
    drawText(
      canvas,
      `FRAME ${i + 1}/${totalFrames}  |  BEFORE F${bIdx}  |  AFTER F${aIdx}  |  ${Math.round(frameDelayMs)}MS/FRAME`,
      pad,
      fy + 10,
      [148, 163, 184, 255],
      1,
    );

    frames.push({ image: canvas, delayMs: frameDelayMs });
  }

  return encodeApng(frames, { width: canvasW, height: canvasH, defaultDelayMs: frameDelayMs, loops: 0 });
}
