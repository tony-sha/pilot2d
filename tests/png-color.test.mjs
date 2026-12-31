import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { createImage, decodePng, encodePng, PNG_MAX_INFLATED_BYTES } from '../src/imaging/png.mjs';
import {
  buildNeutralRamp,
  isHueInRangeDeg,
  oklabToRgb,
  projectOntoNeutralRampLab,
  rgbToLab,
  rgbToOklab,
  wcagContrastRatio,
  wcagLuminance,
} from '../src/imaging/color.mjs';

function makeChunk(type, data) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  let crc = 0xffffffff;
  for (const b of body) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([len, body, crcBuf]);
}

function buildCustomPng({ width, height, bitDepth, colorType, rawScanlines, plte, trns }) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  const chunks = [sig, makeChunk('IHDR', ihdr)];
  if (plte) chunks.push(makeChunk('PLTE', plte));
  if (trns) chunks.push(makeChunk('tRNS', trns));
  chunks.push(makeChunk('IDAT', zlib.deflateSync(rawScanlines)));
  chunks.push(makeChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

test('PNG encode/decode roundtrip preserves RGBA8 pixels', () => {
  const img = createImage(4, 3, [12, 34, 56, 200]);
  img.data[0] = 255;
  img.data[1] = 0;
  img.data[2] = 128;
  img.data[3] = 255;
  const decoded = decodePng(encodePng(img));
  assert.equal(decoded.width, 4);
  assert.equal(decoded.height, 3);
  assert.deepEqual([...decoded.data], [...img.data]);
});

test('PNG decoder supports color types 0, 2, 3 (+tRNS), 4, 6 and 16-bit', () => {
  // Type 0: grayscale 8-bit + tRNS
  const gray = buildCustomPng({
    width: 2,
    height: 1,
    bitDepth: 8,
    colorType: 0,
    rawScanlines: Buffer.from([0, 0, 200]),
    trns: Buffer.from([0, 0]),
  });
  const d0 = decodePng(gray);
  assert.deepEqual([...d0.data], [0, 0, 0, 0, 200, 200, 200, 255]);

  // Type 2: RGB 8-bit + tRNS
  const rgb = buildCustomPng({
    width: 2,
    height: 1,
    bitDepth: 8,
    colorType: 2,
    rawScanlines: Buffer.from([0, 10, 20, 30, 200, 100, 50]),
    trns: Buffer.from([0, 10, 0, 20, 0, 30]),
  });
  const d2 = decodePng(rgb);
  assert.deepEqual([...d2.data], [10, 20, 30, 0, 200, 100, 50, 255]);

  // Type 3: Indexed + tRNS
  const idx = buildCustomPng({
    width: 2,
    height: 1,
    bitDepth: 8,
    colorType: 3,
    plte: Buffer.from([255, 0, 0, 0, 255, 0]),
    trns: Buffer.from([128, 255]),
    rawScanlines: Buffer.from([0, 0, 1]),
  });
  const d3 = decodePng(idx);
  assert.deepEqual([...d3.data], [255, 0, 0, 128, 0, 255, 0, 255]);

  // Type 4: GrayA 8-bit
  const ga = buildCustomPng({
    width: 1,
    height: 1,
    bitDepth: 8,
    colorType: 4,
    rawScanlines: Buffer.from([0, 180, 99]),
  });
  const d4 = decodePng(ga);
  assert.deepEqual([...d4.data], [180, 180, 180, 99]);

  // Type 6: RGBA 16-bit
  const rgba16 = buildCustomPng({
    width: 1,
    height: 1,
    bitDepth: 16,
    colorType: 6,
    rawScanlines: Buffer.from([0, 0xff, 0xff, 0x00, 0x00, 0x80, 0x00, 0xff, 0xff]),
  });
  const d6 = decodePng(rgba16);
  assert.equal(d6.data[0], 255);
  assert.equal(d6.data[1], 0);
  assert.equal(d6.data[2], 128);
  assert.equal(d6.data[3], 255);
});

test('PNG decoder reconstructs all 5 scanline filter types (None, Sub, Up, Average, Paeth)', () => {
  const raw = Buffer.from([
    0, 10, 20, 30, 40, // filter 0 None
    1, 5, 5, 5, 5,     // filter 1 Sub -> 15,25,35,45
    2, 10, 10, 10, 10, // filter 2 Up -> 25,35,45,55
    3, 1, 2, 3, 4,     // filter 3 Avg -> 13, 25, 37, 49 (Wait: a=0 b=25 => 12+1=13, a=13 b=35 => 24+2=26, a=26 b=45 => 35+3=38, a=38 b=55 => 46+4=50)
    4, 0, 0, 0, 0,     // filter 4 Paeth (copies predictor)
  ]);
  const buf = buildCustomPng({ width: 4, height: 5, bitDepth: 8, colorType: 0, rawScanlines: raw });
  const dec = decodePng(buf);
  const px = (x, y) => dec.data[(y * 4 + x) * 4];
  assert.deepEqual([px(0, 0), px(1, 0), px(2, 0), px(3, 0)], [10, 20, 30, 40]);
  assert.deepEqual([px(0, 1), px(1, 1), px(2, 1), px(3, 1)], [5, 10, 15, 20]);
  assert.deepEqual([px(0, 2), px(1, 2), px(2, 2), px(3, 2)], [15, 20, 25, 30]);
  assert.deepEqual([px(0, 3), px(1, 3), px(2, 3), px(3, 3)], [8, 16, 23, 30]);
  assert.equal(px(0, 4), 8);
});

test('PNG decoder blocks pixel bombs and zlib bombs', () => {
  const hugeHeader = buildCustomPng({
    width: 10000,
    height: 10000,
    bitDepth: 8,
    colorType: 6,
    rawScanlines: Buffer.from([0]),
  });
  assert.throws(() => decodePng(hugeHeader), /pixel count.*exceeds limit/i);

  const rawBomb = Buffer.alloc(1024 * 1024, 0);
  const miniBomb = buildCustomPng({
    width: 100,
    height: 100,
    bitDepth: 8,
    colorType: 6,
    rawScanlines: rawBomb,
  });
  assert.throws(
    () => decodePng(miniBomb, { maxInflatedBytes: 1024 }),
    /exceeds limit|safe limit/i,
  );
  assert.equal(PNG_MAX_INFLATED_BYTES, 256 * 1024 * 1024);
});

test('color science: OKLab roundtrip, circular hue wrap, neutral ramp, WCAG contrast', () => {
  for (const rgb of [[0, 0, 0], [255, 255, 255], [217, 30, 54], [242, 180, 65], [128, 130, 135]]) {
    const ok = rgbToOklab(rgb[0], rgb[1], rgb[2]);
    const back = oklabToRgb(ok[0], ok[1], ok[2]);
    assert.ok(Math.abs(back[0] - rgb[0]) <= 1);
    assert.ok(Math.abs(back[1] - rgb[1]) <= 1);
    assert.ok(Math.abs(back[2] - rgb[2]) <= 1);
  }

  // Wrap-around [342, 12]
  assert.equal(isHueInRangeDeg(342, [342, 12]), true);
  assert.equal(isHueInRangeDeg(355, [342, 12]), true);
  assert.equal(isHueInRangeDeg(0, [342, 12]), true);
  assert.equal(isHueInRangeDeg(12, [342, 12]), true);
  assert.equal(isHueInRangeDeg(13, [342, 12]), false);
  assert.equal(isHueInRangeDeg(120, [342, 12]), false);

  // Standard [28, 52]
  assert.equal(isHueInRangeDeg(27.9, [28, 52]), false);
  assert.equal(isHueInRangeDeg(28, [28, 52]), true);
  assert.equal(isHueInRangeDeg(39, [28, 52]), true);
  assert.equal(isHueInRangeDeg(52, [28, 52]), true);
  assert.equal(isHueInRangeDeg(52.1, [28, 52]), false);

  // Full-circle [0, 360] must accept ALL hues (never collapse to [0, 0])
  assert.equal(isHueInRangeDeg(0, [0, 360]), true);
  assert.equal(isHueInRangeDeg(90, [0, 360]), true);
  assert.equal(isHueInRangeDeg(180, [0, 360]), true);
  assert.equal(isHueInRangeDeg(270, [0, 360]), true);
  assert.equal(isHueInRangeDeg(359.9, [0, 360]), true);

  // Upper bound 360 [10, 360] must NOT wrap to accept 0
  assert.equal(isHueInRangeDeg(0, [10, 360]), false);
  assert.equal(isHueInRangeDeg(9.9, [10, 360]), false);
  assert.equal(isHueInRangeDeg(10, [10, 360]), true);
  assert.equal(isHueInRangeDeg(180, [10, 360]), true);
  assert.equal(isHueInRangeDeg(359.9, [10, 360]), true);

  // Degenerate point [0, 0]
  assert.equal(isHueInRangeDeg(0, [0, 0]), true);
  assert.equal(isHueInRangeDeg(360, [0, 0]), true);
  assert.equal(isHueInRangeDeg(1, [0, 0]), false);
  assert.equal(isHueInRangeDeg(359, [0, 0]), false);

  const ramp = buildNeutralRamp({
    baseTones: { dark: '#0D0E12', midDark: '#191B22', midLight: '#C9BFA9', light: '#ECE4D4' },
  });
  const midProj = projectOntoNeutralRampLab(rgbToLab(120, 115, 106), ramp);
  assert.ok(midProj.deltaE < 6, `expected low ΔE for mid-gray, got ${midProj.deltaE}`);

  const ratio = wcagContrastRatio(wcagLuminance(255, 255, 255), wcagLuminance(0, 0, 0));
  assert.ok(Math.abs(ratio - 21) < 0.05);
});

test('P8.2-A9: decodePng verifies CRC32 on IHDR, PLTE, IDAT, and IEND chunks', () => {
  const indexed = buildCustomPng({
    width: 1,
    height: 1,
    bitDepth: 8,
    colorType: 3,
    plte: Buffer.from([255, 0, 0]),
    rawScanlines: Buffer.from([0, 0]),
  });
  // Valid buffer decodes cleanly
  assert.equal(decodePng(indexed).width, 1);

  const corruptChunkCrc = (buf, chunkType) => {
    const copy = Buffer.from(buf);
    let offset = 8;
    while (offset + 12 <= copy.length) {
      const length = copy.readUInt32BE(offset);
      const type = copy.toString('ascii', offset + 4, offset + 8);
      if (type === chunkType) {
        copy[offset + 8 + length + 3] ^= 0xff;
        return copy;
      }
      offset += 12 + length;
    }
    throw new Error(`Chunk ${chunkType} not found`);
  };

  for (const chunkType of ['IHDR', 'PLTE', 'IDAT', 'IEND']) {
    const bad = corruptChunkCrc(indexed, chunkType);
    assert.throws(
      () => decodePng(bad),
      (err) => err && err.code === 'PNG_CRC_MISMATCH' && new RegExp(chunkType).test(err.message),
      `Expected PNG_CRC_MISMATCH for corrupted ${chunkType}`,
    );
  }
});
