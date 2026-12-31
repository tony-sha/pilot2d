import zlib from 'node:zlib';
import { Pilot2DError } from '../security/safe-io.mjs';

export const PNG_MAX_PIXELS = 64_000_000;
export const PNG_MAX_INFLATED_BYTES = 256 * 1024 * 1024;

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

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function samplesPerPixel(colorType) {
  switch (colorType) {
    case 0: return 1; // Grayscale
    case 2: return 3; // RGB
    case 3: return 1; // Indexed
    case 4: return 2; // Grayscale + Alpha
    case 6: return 4; // RGBA
    default:
      throw new Pilot2DError(`Unsupported PNG color type: ${colorType}`, 2, 'PNG_UNSUPPORTED');
  }
}

function validateBitDepth(colorType, bitDepth) {
  const valid = {
    0: [1, 2, 4, 8, 16],
    2: [8, 16],
    3: [1, 2, 4, 8],
    4: [8, 16],
    6: [8, 16],
  }[colorType];
  if (!valid || !valid.includes(bitDepth)) {
    throw new Pilot2DError(
      `Unsupported PNG bit depth ${bitDepth} for color type ${colorType}`,
      2,
      'PNG_UNSUPPORTED',
    );
  }
}

/**
 * Decode a PNG Buffer into { width, height, data: Uint8Array (RGBA8), colorType, bitDepth }.
 * Enforces strict pixel and decompression limits to defeat zlib bombs.
 */
export function decodePng(buffer, options = {}) {
  const maxPixels = options.maxPixels ?? PNG_MAX_PIXELS;
  const maxInflatedBytes = options.maxInflatedBytes ?? PNG_MAX_INFLATED_BYTES;

  if (!Buffer.isBuffer(buffer)) {
    buffer = Buffer.from(buffer);
  }
  if (buffer.length < 33 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Pilot2DError('Invalid PNG signature', 2, 'PNG_INVALID');
  }

  let offset = 8;
  let ihdr = null;
  let plte = null;
  let trns = null;
  const idatChunks = [];
  let sawIend = false;

  while (offset < buffer.length) {
    if (offset + 12 > buffer.length) {
      throw new Pilot2DError('Truncated PNG chunk header', 2, 'PNG_INVALID');
    }
    const length = buffer.readUInt32BE(offset);
    offset += 4;
    if (length > 0x7fffffff || offset + 4 + length + 4 > buffer.length) {
      throw new Pilot2DError('Truncated or oversized PNG chunk', 2, 'PNG_INVALID');
    }
    const typeStart = offset;
    const type = buffer.toString('ascii', offset, offset + 4);
    offset += 4;
    const chunkData = buffer.subarray(offset, offset + length);
    offset += length;
    const expectedCrc = buffer.readUInt32BE(offset);
    offset += 4;

    if (type === 'IHDR' || type === 'PLTE' || type === 'IDAT' || type === 'IEND') {
      const actualCrc = crc32(buffer.subarray(typeStart, typeStart + 4 + length));
      if (actualCrc !== expectedCrc) {
        throw new Pilot2DError(
          `PNG ${type} chunk CRC mismatch (expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)})`,
          2,
          'PNG_CRC_MISMATCH',
        );
      }
    }

    if (type === 'IHDR') {
      if (length !== 13) {
        throw new Pilot2DError('Invalid PNG IHDR length', 2, 'PNG_INVALID');
      }
      const width = chunkData.readUInt32BE(0);
      const height = chunkData.readUInt32BE(4);
      const bitDepth = chunkData[8];
      const colorType = chunkData[9];
      const compression = chunkData[10];
      const filter = chunkData[11];
      const interlace = chunkData[12];
      if (width === 0 || height === 0) {
        throw new Pilot2DError('Invalid PNG dimensions (must be > 0)', 2, 'PNG_INVALID');
      }
      if (width * height > maxPixels) {
        throw new Pilot2DError(
          `PNG pixel count ${width * height} exceeds limit of ${maxPixels}`,
          2,
          'PNG_BOMB_LIMIT',
        );
      }
      if (compression !== 0 || filter !== 0) {
        throw new Pilot2DError('Unsupported PNG compression or filter method', 2, 'PNG_UNSUPPORTED');
      }
      if (interlace !== 0) {
        throw new Pilot2DError('Interlaced PNGs are not supported', 2, 'PNG_UNSUPPORTED');
      }
      validateBitDepth(colorType, bitDepth);
      ihdr = { width, height, bitDepth, colorType };
    } else if (type === 'PLTE') {
      if (length % 3 !== 0 || length === 0 || length > 768) {
        throw new Pilot2DError('Invalid PNG PLTE chunk', 2, 'PNG_INVALID');
      }
      plte = chunkData;
    } else if (type === 'tRNS') {
      trns = chunkData;
    } else if (type === 'IDAT') {
      idatChunks.push(chunkData);
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
  }

  if (!ihdr) {
    throw new Pilot2DError('Missing PNG IHDR chunk', 2, 'PNG_INVALID');
  }
  if (!sawIend || idatChunks.length === 0) {
    throw new Pilot2DError('Incomplete PNG (missing IDAT or IEND)', 2, 'PNG_INVALID');
  }
  if (ihdr.colorType === 3 && !plte) {
    throw new Pilot2DError('Indexed PNG missing PLTE chunk', 2, 'PNG_INVALID');
  }

  const { width, height, bitDepth, colorType } = ihdr;
  const spp = samplesPerPixel(colorType);
  const bitsPerPixel = spp * bitDepth;
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  const expectedRawLen = height * (1 + rowBytes);
  if (expectedRawLen > maxInflatedBytes) {
    throw new Pilot2DError(
      `PNG inflated size ${expectedRawLen} exceeds limit of ${maxInflatedBytes} bytes`,
      2,
      'PNG_BOMB_LIMIT',
    );
  }

  let inflated;
  try {
    inflated = zlib.inflateSync(Buffer.concat(idatChunks), {
      maxOutputLength: Math.min(maxInflatedBytes, expectedRawLen),
    });
  } catch (err) {
    if (err.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength/i.test(err.message)) {
      throw new Pilot2DError(
        `PNG decompression exceeded safe limit (${maxInflatedBytes} bytes)`,
        2,
        'PNG_BOMB_LIMIT',
      );
    }
    throw new Pilot2DError(`PNG zlib inflate failed: ${err.message}`, 2, 'PNG_INVALID');
  }

  if (inflated.length !== expectedRawLen) {
    throw new Pilot2DError(
      `PNG raw scanline length mismatch (got ${inflated.length}, expected ${expectedRawLen})`,
      2,
      'PNG_INVALID',
    );
  }

  // Reconstruct scanlines
  const filterBpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const prevRow = new Uint8Array(rowBytes);
  const currRow = new Uint8Array(rowBytes);
  const rgba = new Uint8Array(width * height * 4);

  // Precompute optional tRNS key colors
  let trnsGray = -1;
  let trnsRgb = null;
  if (trns) {
    if (colorType === 0 && trns.length >= 2) {
      trnsGray = trns.readUInt16BE(0);
    } else if (colorType === 2 && trns.length >= 6) {
      trnsRgb = [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)];
    }
  }

  const readSampleScaled = (row, x, channelOffset) => {
    if (bitDepth === 16) {
      const idx = x * spp * 2 + channelOffset * 2;
      const v16 = (row[idx] << 8) | row[idx + 1];
      return { raw: v16, u8: Math.round(v16 / 257) };
    }
    if (bitDepth === 8) {
      const v8 = row[x * spp + channelOffset];
      return { raw: v8, u8: v8 };
    }
    // 1, 2, or 4 bit grayscale or indexed
    const bitPos = x * bitDepth;
    const byteIdx = bitPos >> 3;
    const shift = 8 - bitDepth - (bitPos & 7);
    const mask = (1 << bitDepth) - 1;
    const raw = (row[byteIdx] >> shift) & mask;
    const scale = 255 / mask;
    return { raw, u8: Math.round(raw * scale) };
  };

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + rowBytes);
    const filterType = inflated[rowStart];
    const srcStart = rowStart + 1;

    for (let i = 0; i < rowBytes; i += 1) {
      const x = inflated[srcStart + i];
      const a = i >= filterBpp ? currRow[i - filterBpp] : 0;
      const b = prevRow[i];
      const c = i >= filterBpp ? prevRow[i - filterBpp] : 0;
      switch (filterType) {
        case 0: currRow[i] = x; break;
        case 1: currRow[i] = (x + a) & 0xff; break;
        case 2: currRow[i] = (x + b) & 0xff; break;
        case 3: currRow[i] = (x + ((a + b) >> 1)) & 0xff; break;
        case 4: currRow[i] = (x + paethPredictor(a, b, c)) & 0xff; break;
        default:
          throw new Pilot2DError(`Unsupported PNG scanline filter type: ${filterType}`, 2, 'PNG_INVALID');
      }
    }

    const outRowOffset = y * width * 4;
    if (colorType === 6 && bitDepth === 8) {
      rgba.set(currRow, outRowOffset);
    } else if (colorType === 2 && bitDepth === 8 && !trnsRgb) {
      for (let x = 0; x < width; x += 1) {
        const si = x * 3;
        const di = outRowOffset + x * 4;
        rgba[di] = currRow[si];
        rgba[di + 1] = currRow[si + 1];
        rgba[di + 2] = currRow[si + 2];
        rgba[di + 3] = 255;
      }
    } else {
      for (let x = 0; x < width; x += 1) {
        const di = outRowOffset + x * 4;
        if (colorType === 0) {
          const g = readSampleScaled(currRow, x, 0);
          rgba[di] = g.u8;
          rgba[di + 1] = g.u8;
          rgba[di + 2] = g.u8;
          rgba[di + 3] = trnsGray >= 0 && g.raw === trnsGray ? 0 : 255;
        } else if (colorType === 2) {
          const r = readSampleScaled(currRow, x, 0);
          const g = readSampleScaled(currRow, x, 1);
          const b = readSampleScaled(currRow, x, 2);
          rgba[di] = r.u8;
          rgba[di + 1] = g.u8;
          rgba[di + 2] = b.u8;
          const isTrans =
            trnsRgb !== null && r.raw === trnsRgb[0] && g.raw === trnsRgb[1] && b.raw === trnsRgb[2];
          rgba[di + 3] = isTrans ? 0 : 255;
        } else if (colorType === 3) {
          const idx = readSampleScaled(currRow, x, 0).raw;
          const pi = idx * 3;
          if (pi + 2 >= plte.length) {
            throw new Pilot2DError(`PNG palette index ${idx} out of range`, 2, 'PNG_INVALID');
          }
          rgba[di] = plte[pi];
          rgba[di + 1] = plte[pi + 1];
          rgba[di + 2] = plte[pi + 2];
          rgba[di + 3] = trns && idx < trns.length ? trns[idx] : 255;
        } else if (colorType === 4) {
          const g = readSampleScaled(currRow, x, 0);
          const a = readSampleScaled(currRow, x, 1);
          rgba[di] = g.u8;
          rgba[di + 1] = g.u8;
          rgba[di + 2] = g.u8;
          rgba[di + 3] = a.u8;
        } else if (colorType === 6) {
          rgba[di] = readSampleScaled(currRow, x, 0).u8;
          rgba[di + 1] = readSampleScaled(currRow, x, 1).u8;
          rgba[di + 2] = readSampleScaled(currRow, x, 2).u8;
          rgba[di + 3] = readSampleScaled(currRow, x, 3).u8;
        }
      }
    }

    prevRow.set(currRow);
  }

  return { width, height, data: rgba, colorType, bitDepth };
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

/**
 * Encode an RGBA8 image { width, height, data } as a PNG Buffer.
 */
export function encodePng(image, { level = 6 } = {}) {
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Pilot2DError('Invalid image dimensions for PNG encoding', 2, 'PNG_INVALID');
  }
  if (data.length !== width * height * 4) {
    throw new Pilot2DError('RGBA8 buffer length does not match width * height * 4', 2, 'PNG_INVALID');
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowBytes = width * 4;
  const raw = Buffer.alloc(height * (1 + rowBytes));
  for (let y = 0; y < height; y += 1) {
    const outStart = y * (1 + rowBytes);
    raw[outStart] = 0; // None filter (fast, deterministic)
    const srcStart = y * rowBytes;
    raw.set(data.subarray(srcStart, srcStart + rowBytes), outStart + 1);
  }

  const idat = zlib.deflateSync(raw, { level });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Create a new RGBA8 image filled with optional [r, g, b, a].
 */
export function createImage(width, height, fill = [0, 0, 0, 0]) {
  const data = new Uint8Array(width * height * 4);
  const [r, g, b, a] = fill;
  if (r || g || b || a) {
    for (let i = 0; i < data.length; i += 4) {
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = a;
    }
  }
  return { width, height, data };
}

export function cloneImage(image) {
  return { width: image.width, height: image.height, data: new Uint8Array(image.data) };
}

export function setPixel(image, x, y, r, g, b, a = 255) {
  const ix = x | 0;
  const iy = y | 0;
  if (ix < 0 || iy < 0 || ix >= image.width || iy >= image.height) return;
  const i = (iy * image.width + ix) * 4;
  if (a >= 255) {
    image.data[i] = r;
    image.data[i + 1] = g;
    image.data[i + 2] = b;
    image.data[i + 3] = 255;
  } else if (a > 0) {
    const srcA = a / 255;
    const dstA = image.data[i + 3] / 255;
    const outA = srcA + dstA * (1 - srcA);
    if (outA > 0) {
      image.data[i] = Math.round((r * srcA + image.data[i] * dstA * (1 - srcA)) / outA);
      image.data[i + 1] = Math.round((g * srcA + image.data[i + 1] * dstA * (1 - srcA)) / outA);
      image.data[i + 2] = Math.round((b * srcA + image.data[i + 2] * dstA * (1 - srcA)) / outA);
      image.data[i + 3] = Math.round(outA * 255);
    }
  }
}

export function fillRect(image, x, y, w, h, color) {
  const [r, g, b, a = 255] = color;
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(image.width, Math.floor(x + w));
  const y1 = Math.min(image.height, Math.floor(y + h));
  for (let py = y0; py < y1; py += 1) {
    for (let px = x0; px < x1; px += 1) {
      setPixel(image, px, py, r, g, b, a);
    }
  }
}

export function strokeRect(image, x, y, w, h, color, thickness = 1) {
  const t = Math.max(1, Math.floor(thickness));
  fillRect(image, x, y, w, t, color);
  fillRect(image, x, y + h - t, w, t, color);
  fillRect(image, x, y, t, h, color);
  fillRect(image, x + w - t, y, t, h, color);
}

export function drawLine(image, x0, y0, x1, y1, color) {
  const [r, g, b, a = 255] = color;
  let ix0 = Math.round(x0);
  let iy0 = Math.round(y0);
  const ix1 = Math.round(x1);
  const iy1 = Math.round(y1);
  const dx = Math.abs(ix1 - ix0);
  const dy = -Math.abs(iy1 - iy0);
  const sx = ix0 < ix1 ? 1 : -1;
  const sy = iy0 < iy1 ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    setPixel(image, ix0, iy0, r, g, b, a);
    if (ix0 === ix1 && iy0 === iy1) break;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      ix0 += sx;
    }
    if (e2 <= dx) {
      err += dx;
      iy0 += sy;
    }
  }
}

/**
 * Resize an RGBA8 image using bilinear filtering.
 */
export function resizeBilinear(src, dstW, dstH) {
  const dst = createImage(dstW, dstH);
  const xRatio = src.width / dstW;
  const yRatio = src.height / dstH;
  for (let dy = 0; dy < dstH; dy += 1) {
    const sy = Math.min(src.height - 1, Math.max(0, (dy + 0.5) * yRatio - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(src.height - 1, y0 + 1);
    const fy = sy - y0;
    for (let dx = 0; dx < dstW; dx += 1) {
      const sx = Math.min(src.width - 1, Math.max(0, (dx + 0.5) * xRatio - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(src.width - 1, x0 + 1);
      const fx = sx - x0;

      const i00 = (y0 * src.width + x0) * 4;
      const i10 = (y0 * src.width + x1) * 4;
      const i01 = (y1 * src.width + x0) * 4;
      const i11 = (y1 * src.width + x1) * 4;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const di = (dy * dstW + dx) * 4;
      for (let c = 0; c < 4; c += 1) {
        dst.data[di + c] = Math.round(
          src.data[i00 + c] * w00 +
          src.data[i10 + c] * w10 +
          src.data[i01 + c] * w01 +
          src.data[i11 + c] * w11,
        );
      }
    }
  }
  return dst;
}

export function blitImage(dst, src, destX, destY) {
  for (let y = 0; y < src.height; y += 1) {
    const dy = destY + y;
    if (dy < 0 || dy >= dst.height) continue;
    for (let x = 0; x < src.width; x += 1) {
      const dx = destX + x;
      if (dx < 0 || dx >= dst.width) continue;
      const si = (y * src.width + x) * 4;
      setPixel(dst, dx, dy, src.data[si], src.data[si + 1], src.data[si + 2], src.data[si + 3]);
    }
  }
}

// Compact crisp 5x7 bitmap font (ASCII 32..95 + lowercase folded to uppercase)
const FONT_5X7 = {
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  '!': ['00100', '00100', '00100', '00100', '00100', '00000', '00100'],
  '"': ['01010', '01010', '01010', '00000', '00000', '00000', '00000'],
  '#': ['01010', '01010', '11111', '01010', '11111', '01010', '01010'],
  '$': ['00100', '01111', '10100', '01110', '00101', '11110', '00100'],
  '%': ['11001', '11010', '00100', '00100', '01011', '10011', '00000'],
  '&': ['01100', '10010', '10100', '01000', '10101', '10010', '01101'],
  "'": ['00100', '00100', '00000', '00000', '00000', '00000', '00000'],
  '(': ['00010', '00100', '01000', '01000', '01000', '00100', '00010'],
  ')': ['01000', '00100', '00010', '00010', '00010', '00100', '01000'],
  '*': ['00000', '00100', '10101', '01110', '10101', '00100', '00000'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
  ',': ['00000', '00000', '00000', '00000', '00110', '00100', '01000'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '10000', '11110', '00001', '00001', '11110'],
  '6': ['01110', '10000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
  ':': ['00000', '00100', '00100', '00000', '00100', '00100', '00000'],
  ';': ['00000', '00100', '00100', '00000', '00100', '00100', '01000'],
  '<': ['00010', '00100', '01000', '10000', '01000', '00100', '00010'],
  '=': ['00000', '00000', '11111', '00000', '11111', '00000', '00000'],
  '>': ['01000', '00100', '00010', '00001', '00010', '00100', '01000'],
  '?': ['01110', '10001', '00001', '00110', '00100', '00000', '00100'],
  '@': ['01110', '10001', '10111', '10101', '10110', '10000', '01110'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11100', '10010', '10001', '10001', '10001', '10010', '11100'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  '[': ['01110', '01000', '01000', '01000', '01000', '01000', '01110'],
  ']': ['01110', '00010', '00010', '00010', '00010', '00010', '01110'],
  '_': ['00000', '00000', '00000', '00000', '00000', '00000', '11111'],
  '|': ['00100', '00100', '00100', '00100', '00100', '00100', '00100'],
};

/**
 * Draw crisp 5x7 bitmap text onto an RGBA8 image.
 */
export function drawText(image, text, x, y, color = [255, 255, 255, 255], scale = 1) {
  const s = Math.max(1, Math.floor(scale));
  const str = String(text ?? '').toUpperCase();
  let cursorX = Math.floor(x);
  const startY = Math.floor(y);
  for (let idx = 0; idx < str.length; idx += 1) {
    const glyph = FONT_5X7[str[idx]] ?? FONT_5X7['?'];
    for (let row = 0; row < 7; row += 1) {
      const line = glyph[row];
      for (let col = 0; col < 5; col += 1) {
        if (line[col] === '1') {
          fillRect(image, cursorX + col * s, startY + row * s, s, s, color);
        }
      }
    }
    cursorX += 6 * s;
  }
}
