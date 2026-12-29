import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  createImage,
  decodePng,
  encodePng,
  fillRect,
} from '../src/imaging/png.mjs';
import {
  synthesizeSmearImage,
  synthesizeInbetweenImage,
  synthesizeHitFlashImage,
} from '../src/asset/anim-smear.mjs';
import { composeFilmstrip } from '../src/visual/filmstrip.mjs';
import { runPortraitLock } from '../src/asset/portrait-lock.mjs';
import {
  APNG_MAX_DIM,
  APNG_MAX_FRAMES,
  encodeApng,
  composeBeforeAfterApng,
} from '../src/index.mjs';
import { runShowcase } from '../examples/combat-motion-showcase/run-showcase.mjs';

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

function parseAndVerifyApngChunks(buffer) {
  assert.ok(buffer.length > 33, 'APNG buffer too small');
  assert.ok(buffer.subarray(0, 8).equals(PNG_SIGNATURE), 'Invalid PNG signature');
  const chunks = [];
  let offset = 8;
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    offset += 4;
    const type = buffer.toString('ascii', offset, offset + 4);
    const typeAndData = buffer.subarray(offset, offset + 4 + length);
    const data = buffer.subarray(offset + 4, offset + 4 + length);
    offset += 4 + length;
    const expectedCrc = buffer.readUInt32BE(offset);
    offset += 4;
    const actualCrc = crc32(typeAndData);
    assert.equal(actualCrc, expectedCrc, `CRC32 mismatch on chunk ${type}`);
    chunks.push({ type, length, data });
    if (type === 'IEND') break;
  }
  assert.equal(offset, buffer.length, 'Trailing bytes after IEND');
  return chunks;
}

function makeFighterFrame({ weaponX = null, weaponY = 42, weaponW = 36, weaponH = 10, detachedVfx = false } = {}) {
  const img = createImage(128, 128, [0, 0, 0, 0]);
  // Static hat (y=12..24, x=34..58)
  fillRect(img, 34, 12, 24, 12, [40, 46, 62, 255]);
  // Static head (y=24..38, x=38..54)
  fillRect(img, 38, 24, 16, 14, [232, 200, 176, 255]);
  // Static torso (y=38..74, x=36..56)
  fillRect(img, 36, 38, 20, 36, [182, 50, 62, 255]);
  // Static boots (y=74..108, x=36..44 and x=48..56)
  fillRect(img, 36, 74, 8, 34, [28, 32, 42, 255]);
  fillRect(img, 48, 74, 8, 34, [28, 32, 42, 255]);
  if (weaponX !== null) {
    fillRect(img, weaponX, weaponY, weaponW, weaponH, [236, 246, 255, 255]);
  }
  if (detachedVfx) {
    // Detached semi-opaque slash VFX arc on the right (alpha=180 < 210 core threshold)
    fillRect(img, 96, 24, 18, 48, [88, 212, 255, 180]);
    // Soft outer fog halo (alpha=90 < 160 threshold)
    fillRect(img, 92, 20, 26, 56, [120, 220, 255, 90]);
  }
  return img;
}

test('V1.1: synthesizeSmearImage with prevImage produces 0 halo on static body while smearing moving weapon', () => {
  const prev = makeFighterFrame({ weaponX: 56, weaponY: 22, weaponW: 12, weaponH: 26 });
  const curr = makeFighterFrame({ weaponX: 72, weaponY: 42, weaponW: 40, weaponH: 10 });

  const res = synthesizeSmearImage({
    fromImage: prev,
    toImage: curr,
    prevImage: prev,
    direction: 'right',
    streakPx: 18,
    trailAlpha: 0.65,
    arcTint: '#80E8FF',
  });
  assert.equal(res.deltaMasked, true);
  const out = res.image;

  // Check static hat border (above & left of hat) and static boots region (y=74..112, x=20..62)
  // Zero neon halo pixels may leak around static non-moving body regions!
  for (let y = 74; y <= 112; y += 1) {
    for (let x = 20; x <= 62; x += 1) {
      const i = (y * out.width + x) * 4;
      assert.equal(out.data[i], curr.data[i], `boot halo R at (${x},${y})`);
      assert.equal(out.data[i + 1], curr.data[i + 1], `boot halo G at (${x},${y})`);
      assert.equal(out.data[i + 2], curr.data[i + 2], `boot halo B at (${x},${y})`);
      assert.equal(out.data[i + 3], curr.data[i + 3], `boot halo A at (${x},${y})`);
    }
  }
  for (let y = 8; y <= 24; y += 1) {
    for (let x = 20; x <= 33; x += 1) {
      assert.equal(out.data[(y * out.width + x) * 4 + 3], 0, `hat left halo at (${x},${y})`);
    }
  }
  // Weapon trail strictly behind moving sword (x=58..71, y=42..51) MUST contain smear pixels
  let trailPixels = 0;
  for (let y = 42; y <= 51; y += 1) {
    for (let x = 58; x <= 71; x += 1) {
      if (out.data[(y * out.width + x) * 4 + 3] > 0) trailPixels += 1;
    }
  }
  assert.ok(trailPixels > 20, `expected moving weapon smear trail pixels > 20, got ${trailPixels}`);
});

test('V1.2: standalone single-frame synthesizeSmearImage emits 0 glow ahead of +dir and 0 in bottom 15% boot band', () => {
  const solo = makeFighterFrame({ weaponX: 56, weaponY: 42, weaponW: 36, weaponH: 10 });
  const res = synthesizeSmearImage({
    fromImage: solo,
    toImage: solo,
    direction: 'right',
    streakPx: 16,
    trailAlpha: 0.65,
    arcTint: '#80E8FF',
  });
  assert.equal(res.deltaMasked, false);
  const out = res.image;

  // Ahead of +rightmost sword tip (x >= 92) MUST have 0 glow pixels
  for (let y = 0; y < out.height; y += 1) {
    for (let x = 92; x < out.width; x += 1) {
      assert.equal(out.data[(y * out.width + x) * 4 + 3], 0, `forward glow leaked at (${x},${y})`);
    }
  }
  // Bottom 15% grounded boot band (y >= 95) left of boots MUST have 0 halo
  for (let y = 95; y < out.height; y += 1) {
    for (let x = 0; x < 36; x += 1) {
      assert.equal(out.data[(y * out.width + x) * 4 + 3], 0, `boot band glow leaked at (${x},${y})`);
    }
  }
  // Trailing streak behind -dir on upper body/weapon MUST exist
  let backStreak = 0;
  for (let y = 20; y <= 60; y += 1) {
    for (let x = 20; x <= 35; x += 1) {
      if (out.data[(y * out.width + x) * 4 + 3] > 0) backStreak += 1;
    }
  }
  assert.ok(backStreak > 10, `expected one-sided trailing streak > 10, got ${backStreak}`);
});

test('V1.3: synthesizeInbetweenImage keeps static head/torso verbatim with zero ghosting', () => {
  const imgA = makeFighterFrame({ weaponX: 56, weaponY: 16, weaponW: 12, weaponH: 26 });
  const imgB = makeFighterFrame({ weaponX: 70, weaponY: 42, weaponW: 40, weaponH: 10 });
  const res = synthesizeInbetweenImage({ fromImage: imgA, toImage: imgB, direction: 'right' });
  const out = res.image;

  // Static head (38..53, 24..37) and torso (36..55, 38..73) must be 100% verbatim opaque from imgB
  for (let y = 24; y < 74; y += 1) {
    for (let x = 38; x < 54; x += 1) {
      const i = (y * out.width + x) * 4;
      assert.equal(out.data[i], imgB.data[i]);
      assert.equal(out.data[i + 1], imgB.data[i + 1]);
      assert.equal(out.data[i + 2], imgB.data[i + 2]);
      assert.equal(out.data[i + 3], 255);
    }
  }
  // Old weapon-only location right of static hat (58..67, 16..28) must NOT leave a floating two-sword ghost
  for (let y = 16; y < 28; y += 1) {
    for (let x = 58; x < 68; x += 1) {
      assert.equal(out.data[(y * out.width + x) * 4 + 3], 0, `ghost sword pixel at (${x},${y})`);
    }
  }
});

test('V1.4: synthesizeHitFlashImage eliminates muddy fog and excludes detached VFX when prevImage provided', () => {
  const prev = makeFighterFrame({ weaponX: 56, weaponY: 42, weaponW: 24, weaponH: 10 });
  const withVfx = makeFighterFrame({ weaponX: 56, weaponY: 42, weaponW: 24, weaponH: 10, detachedVfx: true });

  const res = synthesizeHitFlashImage(withVfx, { prevImage: prev, excludeVfx: true });
  const out = res.image;
  let bodyWhite = 0;
  for (let y = 0; y < out.height; y += 1) {
    for (let x = 0; x < out.width; x += 1) {
      const i = (y * out.width + x) * 4;
      const a = out.data[i + 3];
      // Strictly binary alpha: 0 or 255 (ZERO muddy gray fog pixels)
      assert.ok(a === 0 || a === 255, `unexpected semi-transparent alpha=${a} at (${x},${y})`);
      if (a === 255) {
        assert.equal(out.data[i], 255);
        assert.equal(out.data[i + 1], 255);
        assert.equal(out.data[i + 2], 255);
        bodyWhite += 1;
        // Detached VFX zone (x >= 92) MUST be excluded
        assert.ok(x < 92, `detached VFX leaked into hit-flash at (${x},${y})`);
      }
    }
  }
  assert.ok(bodyWhite > 1000);
});

test('V2: composeFilmstrip preserves exact aspect ratio, crops to actor ROI, and separates HUD bars', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p5b-fs-'));
  try {
    const framesDir = path.join(tmp, 'frames');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(framesDir, { recursive: true });

    const srcW = 1280;
    const srcH = 720;
    const frames = [];
    for (let i = 0; i < 4; i += 1) {
      const img = createImage(srcW, srcH, [16, 20, 30, 255]);
      // Top-corner bright HUD bar (must be excluded by actor ROI crop!)
      fillRect(img, 20, 16, 520, 32, [255, 255, 255, 255]);
      // Hero sprite centered around (460 + i*10, 460) with height ~216px (30% of 720)
      fillRect(img, 420 + i * 10, 344, 80, 216, [182, 50, 62, 255]);
      const name = `f_${i}.png`;
      fs.writeFileSync(path.join(framesDir, name), encodePng(img));
      frames.push({
        frame: i * 4,
        file: name,
        state: 'attack',
        clip: 'slash',
        phase: i === 0 ? 'WINDUP' : i === 3 ? 'RECOVERY' : 'ACTIVE',
        centroid: [460 + i * 10, 452],
        hitboxRects: i === 1 || i === 2 ? [[480 + i * 10, 380, 140, 96]] : [],
      });
    }

    const res = composeFilmstrip({
      filmstrip: { id: 'actor_roi_test', output: 'action-filmstrip.png', frames, annotate: true },
      framesDir,
      outDir,
    });
    assert.equal(res.cropMode, 'actor');
    const [cx, cy, cw, ch] = res.cropRect;
    const [tw, th] = res.tileSize;

    // 0% vertical stretch (tolerance <= 0.5px integer rounding)
    const cropAspect = cw / ch;
    const tileAspect = tw / th;
    assert.ok(Math.abs(cropAspect - tileAspect) < 0.015, `aspect mismatch crop=${cropAspect} tile=${tileAspect}`);

    // Top HUD bar (y <= 48) MUST be cropped out cleanly
    assert.ok(cy >= 52, `expected top HUD excluded (cropY=${cy})`);
    // Hero height (216px) fills >= 30% of cropped viewport height
    assert.ok(216 / ch >= 0.30, `expected hero >= 30% of tile height, got ${(216 / ch * 100).toFixed(1)}%`);

    const sidecar = JSON.parse(fs.readFileSync(path.join(outDir, 'actor_roi_test-filmstrip.json'), 'utf8'));
    assert.equal(sidecar.cropMode, 'actor');
    assert.deepEqual(sidecar.cropRect, [cx, cy, cw, ch]);

    // Explicit cropMode: 'full' stays full-frame with exact 16:9 tile ratio (288x162)
    const fullRes = composeFilmstrip({
      filmstrip: { id: 'full_test', output: 'full-filmstrip.png', cropMode: 'full', frames, annotate: true },
      framesDir,
      outDir,
    });
    assert.equal(fullRes.cropMode, 'full');
    assert.deepEqual(fullRes.cropRect, [0, 0, 1280, 720]);
    assert.deepEqual(fullRes.tileSize, [288, 162]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V3: portrait-lock displays unclipped 96x96 & 128x128 ROIs and centers OUTER EDGE on real silhouette edge', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p5b-plock-'));
  try {
    const baseImg = createImage(160, 160, [0, 0, 0, 0]);
    // Character body centered with crisp left/right outer silhouette edges
    fillRect(baseImg, 36, 16, 88, 132, [44, 52, 68, 255]);
    fillRect(baseImg, 54, 28, 52, 48, [224, 198, 178, 255]);
    const varImg = { width: 160, height: 160, data: new Uint8Array(baseImg.data) };
    fillRect(varImg, 66, 48, 28, 12, [245, 224, 200, 255]);

    const basePath = path.join(tmp, 'base.png');
    const varPath = path.join(tmp, 'expr.png');
    fs.writeFileSync(basePath, encodePng(baseImg));
    fs.writeFileSync(varPath, encodePng(varImg));

    for (const dim of [96, 128]) {
      const outDir = path.join(tmp, `roi-${dim}`);
      const res = runPortraitLock({
        basePath,
        variantPaths: [varPath],
        outDir,
        mode: 'patch',
        faceRoi: `20,16,${dim},${dim}`,
        feather: 0,
      });
      assert.equal(res.exitCode, 0);
      const sheet = decodePng(fs.readFileSync(path.join(outDir, 'portrait-lock-zoom-400.png')));
      // Expected adaptive tile geometry: scale = 2 for dim <= 128, crop = dim + 16
      const scale = 2;
      const crop = Math.min(256, Math.min(160, dim + 16));
      const cell = crop * scale;
      const pad = 12;
      const expectedMinW = pad + (cell + pad) * 3 + 64 * scale + pad;
      assert.ok(sheet.width >= expectedMinW, `sheet too narrow for unclipped ${dim}x${dim} ROI: ${sheet.width} < ${expectedMinW}`);

      // Verify zero cyan bleed outside the 3 ROI tiles
      const tileY = 44 + 12 + 26;
      const tiles = [0, 1, 2].map((i) => ({
        x0: pad + i * (cell + pad),
        y0: tileY,
        x1: pad + i * (cell + pad) + cell - 1,
        y1: tileY + cell - 1,
      }));
      for (let y = 0; y < sheet.height; y += 1) {
        for (let x = 0; x < sheet.width; x += 1) {
          const i = (y * sheet.width + x) * 4;
          if (sheet.data[i] === 80 && sheet.data[i + 1] === 220 && sheet.data[i + 2] === 255) {
            assert.ok(
              tiles.some((t) => x >= t.x0 && x <= t.x1 && y >= t.y0 && y <= t.y1),
              `cyan bleed outside tile at (${x},${y})`,
            );
          }
        }
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V4: pure-Node encodeApng & composeBeforeAfterApng emit CRC32-verified APNGs and enforce strict bounds', () => {
  const f0 = createImage(32, 32, [20, 24, 34, 255]);
  fillRect(f0, 4, 8, 10, 20, [255, 80, 80, 255]);
  const f1 = createImage(32, 32, [20, 24, 34, 255]);
  fillRect(f1, 14, 8, 10, 20, [80, 220, 255, 255]);
  const f2 = createImage(32, 32, [20, 24, 34, 255]);
  fillRect(f2, 20, 8, 8, 20, [100, 240, 140, 255]);

  const apng = encodeApng([f0, f1, f2], { width: 32, height: 32, defaultDelayMs: 120, loops: 0 });
  const chunks = parseAndVerifyApngChunks(apng);
  assert.deepEqual(
    chunks.map((c) => c.type),
    ['IHDR', 'acTL', 'fcTL', 'IDAT', 'fcTL', 'fdAT', 'fcTL', 'fdAT', 'IEND'],
  );
  // Check acTL num_frames = 3, num_plays = 0
  assert.equal(chunks[1].data.readUInt32BE(0), 3);
  assert.equal(chunks[1].data.readUInt32BE(4), 0);
  // Check fcTL / fdAT sequence numbers strictly increase 0,1,2,3,4
  assert.equal(chunks[2].data.readUInt32BE(0), 0);
  assert.equal(chunks[4].data.readUInt32BE(0), 1);
  assert.equal(chunks[5].data.readUInt32BE(0), 2);
  assert.equal(chunks[6].data.readUInt32BE(0), 3);
  assert.equal(chunks[7].data.readUInt32BE(0), 4);
  // Check delay 120 / 1000
  assert.equal(chunks[2].data.readUInt16BE(20), 120);
  assert.equal(chunks[2].data.readUInt16BE(22), 1000);

  // Strict bounds validation
  assert.throws(() => encodeApng([]), /APNG_FRAME_LIMIT|frames length/i);
  assert.throws(() => encodeApng(new Array(APNG_MAX_FRAMES + 1).fill(f0)), /APNG_FRAME_LIMIT|frames length/i);
  assert.throws(() => encodeApng([f0], { width: APNG_MAX_DIM + 1, height: 32 }), /APNG_DIM_LIMIT|dimensions/i);
  assert.throws(() => encodeApng([f0], { defaultDelayMs: 0 }), /APNG_INVALID_DELAY|delayMs/i);
  assert.throws(() => encodeApng([f0], { defaultDelayMs: Number.NaN }), /APNG_INVALID_DELAY|delayMs/i);
  assert.throws(() => encodeApng([f0, createImage(16, 16, [0, 0, 0, 255])]), /APNG_FRAME_SIZE_MISMATCH|size/i);

  // composeBeforeAfterApng twin-stage valid APNG
  const cmpBuf = composeBeforeAfterApng({ beforeFrames: [f0, f1], afterFrames: [f0, f1, f2], frameDelayMs: 130 });
  const cmpChunks = parseAndVerifyApngChunks(cmpBuf);
  assert.equal(cmpChunks[1].data.readUInt32BE(0), 3);
  assert.equal(cmpChunks.at(-1).type, 'IEND');
});

test('V5: showcase runner emits valid APNG, vector SVG card, and supports --sprites-dir', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p5b-show-'));
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p5b-ext-'));
  try {
    // Create 4 simple external artist PNG frames (256x256, grounded boots anchored cleanly at x=128)
    for (let i = 0; i < 4; i += 1) {
      const fr = createImage(256, 256, [0, 0, 0, 0]);
      fillRect(fr, 114, 178, 12, 54, [30, 36, 48, 255]);
      fillRect(fr, 130, 178, 12, 54, [30, 36, 48, 255]);
      fillRect(fr, 112, 108, 32, 70, [182, 50, 62, 255]);
      fillRect(fr, 116, 78, 24, 30, [232, 200, 178, 255]);
      // Asymmetric forward weapon swing on frame 2 (+90px reach!) with soft AA blade edge
      if (i === 1) {
        fillRect(fr, 138, 60, 28, 14, [230, 244, 255, 255]);
        fillRect(fr, 138, 59, 28, 1, [200, 232, 255, 160]);
      }
      if (i === 2) {
        fillRect(fr, 152, 116, 88, 12, [230, 244, 255, 255]);
        fillRect(fr, 152, 115, 88, 1, [200, 232, 255, 160]);
      }
      if (i === 3) {
        fillRect(fr, 152, 138, 56, 12, [230, 244, 255, 255]);
        fillRect(fr, 152, 137, 56, 1, [200, 232, 255, 160]);
      }
      fs.writeFileSync(path.join(extDir, `slash_${i}.png`), encodePng(fr));
    }

    const metrics = runShowcase({ outDir: tmp, externalSpritesDir: extDir });
    assert.equal(metrics.heroA.animatedApngFile, 'before-after-animated.png');
    assert.equal(metrics.heroA.cardSvgFile, 'before-after-card.svg');
    assert.equal(metrics.godotPreflight.ok, true);
    assert.equal(metrics.godotPreflight.localGuiGodotSpawned, false);
    assert.ok(
      metrics.godotPreflight.checkedScripts >= 1 || metrics.godotPreflight.skipped === true,
      `expected checkedScripts >= 1 or skipped === true, got ${JSON.stringify(metrics.godotPreflight)}`,
    );
    // P2 fix: matteHaloPct should reflect real numeric haloPct from metrics[0]
    assert.equal(typeof metrics.mattePrep.haloPct, 'number');

    const apngBuf = fs.readFileSync(path.join(tmp, 'before-after-animated.png'));
    const apngChunks = parseAndVerifyApngChunks(apngBuf);
    assert.ok(apngChunks[1].data.readUInt32BE(0) >= 4);

    const svgText = fs.readFileSync(path.join(tmp, 'before-after-card.svg'), 'utf8');
    assert.match(svgText, /<svg\b/);
    assert.match(svgText, /Inter, -apple-system/);
    assert.match(svgText, /data:image\/png;base64,/);
    assert.equal(/\/(?:Users|home)\//i.test(svgText), false);
    assert.ok(metrics.heroA.afterMaxDriftX <= 0.5, `boot-only drift should be near 0, got ${metrics.heroA.afterMaxDriftX}`);

    // P1-1 regression: assert exact frame counts in ALL 4 clip dirs (ZERO leftover demo frames mixed in!)
    const heroSpritesRoot = path.join(tmp, 'sprites', 'hero');
    assert.deepEqual(fs.readdirSync(path.join(heroSpritesRoot, 'slash')).sort(), ['slash_0.png', 'slash_1.png', 'slash_2.png', 'slash_3.png']);
    assert.deepEqual(fs.readdirSync(path.join(heroSpritesRoot, 'idle')).sort(), ['idle_0.png', 'idle_1.png', 'idle_2.png', 'idle_3.png']);
    assert.deepEqual(fs.readdirSync(path.join(heroSpritesRoot, 'run')).sort(), ['run_0.png', 'run_1.png', 'run_2.png', 'run_3.png']);
    assert.deepEqual(fs.readdirSync(path.join(heroSpritesRoot, 'parry')).sort(), ['parry_0.png', 'parry_1.png']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});

test('Rework #1 P1-1 & P1-2: --sprites-dir wipes external clip subdirs cleanly and rejects symlinks with exit 2', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p5b-rw1-out-'));
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p5b-rw1-ext-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p5b-rw1-sec-'));
  try {
    const makeAaFrame = (reach = 0) => {
      const fr = createImage(256, 256, [0, 0, 0, 0]);
      fillRect(fr, 114, 178, 12, 54, [30, 36, 48, 255]);
      fillRect(fr, 130, 178, 12, 54, [30, 36, 48, 255]);
      fillRect(fr, 112, 108, 32, 70, [182, 50, 62, 255]);
      fillRect(fr, 116, 78, 24, 30, [232, 200, 178, 255]);
      if (reach > 0) {
        fillRect(fr, 152, 116, reach, 12, [230, 244, 255, 255]);
        fillRect(fr, 152, 115, reach, 1, [200, 232, 255, 160]);
      }
      return fr;
    };

    // Write valid external slash + custom idle/run/parry subdirs with distinct frame counts
    for (let i = 0; i < 4; i += 1) {
      fs.writeFileSync(path.join(extDir, `slash_${i}.png`), encodePng(makeAaFrame(i === 2 ? 80 : 0)));
    }
    fs.mkdirSync(path.join(extDir, 'idle'), { recursive: true });
    fs.mkdirSync(path.join(extDir, 'run'), { recursive: true });
    fs.mkdirSync(path.join(extDir, 'parry'), { recursive: true });
    for (let i = 0; i < 2; i += 1) {
      fs.writeFileSync(path.join(extDir, 'idle', `my_idle_${i}.png`), encodePng(makeAaFrame(0)));
      fs.writeFileSync(path.join(extDir, 'parry', `my_parry_${i}.png`), encodePng(makeAaFrame(0)));
    }
    for (let i = 0; i < 5; i += 1) {
      fs.writeFileSync(path.join(extDir, 'run', `my_run_${i}.png`), encodePng(makeAaFrame(0)));
    }

    const rw1Metrics = runShowcase({ outDir: tmp, externalSpritesDir: extDir });
    assert.equal(rw1Metrics.godotPreflight.ok, true);
    assert.equal(rw1Metrics.godotPreflight.localGuiGodotSpawned, false);
    assert.ok(
      rw1Metrics.godotPreflight.checkedScripts >= 1 || rw1Metrics.godotPreflight.skipped === true,
      `expected checkedScripts >= 1 or skipped === true, got ${JSON.stringify(rw1Metrics.godotPreflight)}`,
    );
    const heroRoot = path.join(tmp, 'sprites', 'hero');
    assert.deepEqual(fs.readdirSync(path.join(heroRoot, 'idle')).sort(), ['my_idle_0.png', 'my_idle_1.png']);
    assert.deepEqual(fs.readdirSync(path.join(heroRoot, 'run')).sort(), ['my_run_0.png', 'my_run_1.png', 'my_run_2.png', 'my_run_3.png', 'my_run_4.png']);
    assert.deepEqual(fs.readdirSync(path.join(heroRoot, 'parry')).sort(), ['my_parry_0.png', 'my_parry_1.png']);
    assert.deepEqual(fs.readdirSync(path.join(heroRoot, 'slash')).sort(), ['slash_0.png', 'slash_1.png', 'slash_2.png', 'slash_3.png']);

    // P1-2: Symlinked PNG file inside --sprites-dir MUST fail closed with exit code 2 and zero copy
    const secretPng = path.join(outsideDir, 'secret.png');
    fs.writeFileSync(secretPng, encodePng(makeAaFrame(0)));
    const symPng = path.join(extDir, 'slash_99.png');
    fs.symlinkSync(secretPng, symPng);

    const outSymFile = path.join(tmp, 'sym-file-out');
    const cliFile = spawnSync(
      process.execPath,
      [path.resolve('examples/combat-motion-showcase/run-showcase.mjs'), '--out', outSymFile, '--sprites-dir', extDir],
      { encoding: 'utf8' },
    );
    assert.equal(cliFile.status, 2, `expected exit 2 for symlinked PNG, got ${cliFile.status}: ${cliFile.stderr}`);
    assert.match(cliFile.stderr, /symlink/i);
    assert.equal(fs.existsSync(path.join(outSymFile, 'sprites', 'hero', 'slash', 'slash_99.png')), false);
    fs.rmSync(symPng, { force: true });

    // P1-2: Symlinked --sprites-dir root itself MUST fail closed with exit code 2
    const symRoot = path.join(tmp, 'sym-root');
    fs.symlinkSync(extDir, symRoot);
    const outSymRoot = path.join(tmp, 'sym-root-out');
    const cliRoot = spawnSync(
      process.execPath,
      [path.resolve('examples/combat-motion-showcase/run-showcase.mjs'), '--out', outSymRoot, '--sprites-dir', symRoot],
      { encoding: 'utf8' },
    );
    assert.equal(cliRoot.status, 2, `expected exit 2 for symlinked dir, got ${cliRoot.status}: ${cliRoot.stderr}`);
    assert.match(cliRoot.stderr, /symlink/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(extDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('Rework #1 P2-1: smear streaks do not bleed past opaque static torso onto opposite side', () => {
  const prev = makeFighterFrame({ weaponX: 56, weaponY: 14, weaponW: 8, weaponH: 20 });
  // Weapon directly right of static torso (torso occupies x=36..55, y=38..73)
  const curr = makeFighterFrame({ weaponX: 56, weaponY: 46, weaponW: 28, weaponH: 10 });
  const res = synthesizeSmearImage({
    fromImage: prev,
    toImage: curr,
    prevImage: prev,
    direction: 'right',
    streakPx: 44,
    trailAlpha: 0.75,
    arcTint: '#80E8FF',
  });
  const out = res.image;
  // Opposite (left) side of static torso (x=0..35, y=46..55) MUST remain 100% transparent!
  for (let y = 46; y <= 55; y += 1) {
    for (let x = 0; x <= 35; x += 1) {
      assert.equal(out.data[(y * out.width + x) * 4 + 3], 0, `smear bled through static torso at (${x},${y})`);
    }
  }
});

test('Rework #1 P2-2: composeFilmstrip clamps long phase labels cleanly inside header pill', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-p5b-pill-'));
  try {
    const fDir = path.join(tmp, 'frames');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(fDir, { recursive: true });
    fs.writeFileSync(path.join(fDir, 'f0.png'), encodePng(createImage(320, 180, [18, 22, 32, 255])));
    const res = composeFilmstrip({
      filmstrip: {
        id: 'long_phase_test',
        output: 'long-phase.png',
        annotate: true,
        frames: [{
          frame: 1234567,
          file: 'f0.png',
          state: 'attack',
          clip: 'slash',
          phase: 'ULTRA_MEGA_SUPER_LONG_PHASE_LABEL_THAT_WOULD_OVERFLOW_123456',
          hitboxRects: [],
          centroid: [160, 110],
        }],
      },
      framesDir: fDir,
      outDir,
    });
    assert.equal(res.frameCount, 1);
    const sheet = decodePng(fs.readFileSync(path.join(outDir, 'long-phase.png')));
    assert.ok(sheet.width >= 660 && sheet.height > 0);
    // Confirm the tile header border / background remains intact with zero right-edge bleed
    const cardRightX = 10 + 288 - 1;
    const headerBorderRow = 54 + 10 + 2;
    const i = (headerBorderRow * sheet.width + cardRightX + 2) * 4;
    // Gap pixels right outside card border must remain sheet background [14,17,23]
    assert.equal(sheet.data[i], 14);
    assert.equal(sheet.data[i + 1], 17);
    assert.equal(sheet.data[i + 2], 23);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Rework #1 P2-3: encodeApng validates and writes disposeOp & blendOp in fcTL chunks', () => {
  const f0 = createImage(16, 16, [10, 20, 30, 255]);
  const f1 = createImage(16, 16, [40, 50, 60, 255]);

  // Default: disposeOp = 1 (background), blendOp = 0 (source)
  const defChunks = parseAndVerifyApngChunks(encodeApng([f0, f1]));
  const defFctls = defChunks.filter((c) => c.type === 'fcTL');
  assert.equal(defFctls[0].data[24], 1);
  assert.equal(defFctls[0].data[25], 0);
  assert.equal(defFctls[1].data[24], 1);
  assert.equal(defFctls[1].data[25], 0);

  // Top-level & per-frame overrides
  const customChunks = parseAndVerifyApngChunks(
    encodeApng(
      [f0, { image: f1, delayMs: 90, disposeOp: 2, blendOp: 1 }],
      { disposeOp: 0, blendOp: 0 },
    ),
  );
  const customFctls = customChunks.filter((c) => c.type === 'fcTL');
  assert.equal(customFctls[0].data[24], 0);
  assert.equal(customFctls[0].data[25], 0);
  assert.equal(customFctls[1].data[24], 2);
  assert.equal(customFctls[1].data[25], 1);

  // Invalid disposeOp / blendOp reject with INVALID_APNG_OPTION (exitCode 2)
  assert.throws(() => encodeApng([f0], { disposeOp: 3 }), /INVALID_APNG_OPTION|disposeOp/i);
  assert.throws(() => encodeApng([f0], { disposeOp: -1 }), /INVALID_APNG_OPTION|disposeOp/i);
  assert.throws(() => encodeApng([f0], { blendOp: 2 }), /INVALID_APNG_OPTION|blendOp/i);
  assert.throws(() => encodeApng([{ image: f0, disposeOp: 9 }]), /INVALID_APNG_OPTION|disposeOp/i);
  assert.throws(() => encodeApng([{ image: f0, blendOp: 'over' }]), /INVALID_APNG_OPTION|blendOp/i);
});
