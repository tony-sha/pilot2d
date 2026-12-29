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
  setPixel,
} from '../src/imaging/png.mjs';
import { inferPartPivotNorm, parseSheetGridSpec, parseSliceFramesSpec } from '../src/asset/sheet-ingest.mjs';
import { validateSheetIngestReport } from '../src/schema/sheet-ingest.mjs';
import { validateMotionAuditReport } from '../src/schema/motion-audit.mjs';
import { locateGodotBinary } from '../src/drivers/godot4.mjs';

const CLI = path.resolve('bin/pilot2d.mjs');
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

function verifyApngBuffer(buf, expectedFrames) {
  assert.ok(buf.length > 33, 'APNG buffer too small');
  assert.ok(buf.subarray(0, 8).equals(PNG_SIGNATURE), 'Invalid PNG/APNG signature');
  let off = 8;
  let numFrames = 0;
  let numPlays = -1;
  let fctlCount = 0;
  let fdatCount = 0;
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    off += 4;
    const type = buf.toString('ascii', off, off + 4);
    const typeAndData = buf.subarray(off, off + 4 + len);
    const data = buf.subarray(off + 4, off + 4 + len);
    off += 4 + len;
    const expectedCrc = buf.readUInt32BE(off);
    off += 4;
    assert.equal(crc32(typeAndData), expectedCrc, `CRC mismatch on APNG chunk ${type}`);
    if (type === 'acTL') {
      numFrames = data.readUInt32BE(0);
      numPlays = data.readUInt32BE(4);
    } else if (type === 'fcTL') {
      fctlCount += 1;
    } else if (type === 'fdAT') {
      fdatCount += 1;
    } else if (type === 'IEND') {
      break;
    }
  }
  assert.equal(off, buf.length, 'Trailing bytes after IEND');
  assert.equal(numFrames, expectedFrames, 'acTL num_frames mismatch');
  assert.equal(numPlays, 0, 'APNG should loop infinitely (num_plays=0)');
  assert.equal(fctlCount, expectedFrames, 'fcTL count mismatch');
  assert.equal(fdatCount, Math.max(0, expectedFrames - 1), 'fdAT count mismatch');
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, envExtra = {}) {
  const env = { ...process.env, ...envExtra };
  delete env.PILOT2D_ALLOW_LOCAL_GUI;
  return spawnSync(process.execPath, [CLI, ...args], {
    env,
    encoding: 'utf8',
    timeout: 60_000,
    shell: false,
  });
}

function tryLocateGodot() {
  try {
    return locateGodotBinary();
  } catch {
    return null;
  }
}

function drawWalkerPose(canvas, ox, oy, cellW, cellH, poseIdx, { scale = 1.0, bgColor = [143, 166, 154, 255], includePocket = true } = {}) {
  const cx = ox + Math.round(cellW / 2);
  const floorY = oy + cellH - 18 - (poseIdx % 3 === 1 ? 5 : 0); // intentional vertical drift
  const s = scale;
  const h = (px) => Math.max(1, Math.round(px * s));
  const w = (px) => Math.max(1, Math.round(px * s));

  const torsoW = w(26);
  const torsoH = h(32);
  const torsoBob = Math.round(Math.sin((poseIdx / 6) * Math.PI * 2) * 3 * s);
  const legLen = h(28);
  const legStride = Math.round(Math.sin((poseIdx / 6) * Math.PI * 2) * 14 * s);
  const armSwing = -legStride;
  const headSize = h(22);

  // Back leg
  const blX = cx - Math.round(legStride * 0.8) - w(4);
  const blTopY = floorY - legLen;
  fillRect(canvas, blX, blTopY, w(9), legLen, [34, 42, 60, 255]);
  fillRect(canvas, blX, floorY - h(6), w(13), h(6), [22, 26, 36, 255]);

  // Front leg
  const flX = cx + Math.round(legStride * 0.8) - w(4);
  const flTopY = floorY - legLen;
  fillRect(canvas, flX, flTopY, w(9), legLen, [52, 64, 92, 255]);
  fillRect(canvas, flX, floorY - h(6), w(14), h(6), [28, 32, 46, 255]);

  // Torso jacket (with optional enclosed key-color pocket between arm and torso)
  const torsoX = cx - Math.round(torsoW / 2);
  const torsoY = floorY - legLen - torsoH + torsoBob;
  fillRect(canvas, torsoX, torsoY, torsoW, torsoH, [196, 68, 62, 255]);
  // Inner crisp shirt accent (white — must survive flood matting!)
  fillRect(canvas, cx - w(4), torsoY + h(4), w(8), h(12), [248, 248, 246, 255]);

  // Curved arm forming an enclosed flat background pocket when includePocket=true
  if (includePocket) {
    const ax = torsoX - w(12);
    const ay = torsoY + h(4);
    fillRect(canvas, ax, ay, w(14), h(6), [40, 48, 66, 255]);
    fillRect(canvas, ax, ay, w(5), h(20), [40, 48, 66, 255]);
    fillRect(canvas, ax, ay + h(16), w(14), h(5), [40, 48, 66, 255]);
    // Pocket stays bgColor
    fillRect(canvas, ax + w(5), ay + h(6), Math.max(3, w(7)), Math.max(4, h(10)), bgColor);
  } else {
    fillRect(canvas, torsoX + torsoW - 2 + Math.round(armSwing * 0.35), torsoY + h(4), w(8), h(20), [40, 48, 66, 255]);
  }
  // Swinging front arm
  fillRect(canvas, torsoX + torsoW - w(2) + Math.round(armSwing * 0.4), torsoY + h(4), w(8), h(20), [60, 74, 102, 255]);

  // Head + visor band
  const headX = cx - Math.round(headSize / 2);
  const headY = torsoY - headSize + h(2);
  fillRect(canvas, headX, headY, headSize, headSize, [238, 206, 178, 255]);
  fillRect(canvas, headX, headY, headSize, h(7), [36, 42, 58, 255]);
  fillRect(canvas, headX + w(5), headY + h(10), w(4), h(4), [24, 28, 38, 255]);
  fillRect(canvas, headX + headSize - w(9), headY + h(10), w(4), h(4), [24, 28, 38, 255]);
}

function drawTexturedFloorScene(width, height, scrollOffsetPx) {
  const img = createImage(width, height, [28, 34, 48, 255]);
  // Subtle sky band
  for (let y = 0; y < Math.floor(height * 0.62); y += 1) {
    const t = y / (height * 0.62);
    fillRect(img, 0, y, width, 1, [
      Math.round(30 + t * 24),
      Math.round(38 + t * 28),
      Math.round(56 + t * 32),
      255,
    ]);
  }
  // Rich high-frequency textured floor (tiles + stones + mortar lines) scrolling across actor box!
  const floorY = Math.floor(height * 0.62);
  for (let y = floorY; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const wx = x + scrollOffsetPx;
      const tileX = Math.floor(wx / 16);
      const tileY = Math.floor((y - floorY) / 14);
      const edge = (wx % 16 === 0) || ((y - floorY) % 14 === 0);
      const checker = (tileX + tileY) % 2 === 0;
      const grain = ((wx * 13 + y * 7) % 19) - 9;
      let r = checker ? 116 : 68;
      let g = checker ? 104 : 62;
      let b = checker ? 86 : 56;
      if (edge) {
        r = 32;
        g = 30;
        b = 28;
      }
      setPixel(
        img,
        x,
        y,
        Math.max(0, Math.min(255, r + grain)),
        Math.max(0, Math.min(255, g + grain)),
        Math.max(0, Math.min(255, b + grain)),
        255,
      );
    }
  }
  fillRect(img, 0, floorY, width, 3, [154, 138, 108, 255]);
  return img;
}

function compositeActorOpaque(dst, src, destX, destY) {
  for (let y = 0; y < src.height; y += 1) {
    const py = destY + y;
    if (py < 0 || py >= dst.height) continue;
    for (let x = 0; x < src.width; x += 1) {
      const px = destX + x;
      if (px < 0 || px >= dst.width) continue;
      const si = (y * src.width + x) * 4;
      const a = src.data[si + 3];
      if (a < 32) continue;
      const af = a / 255;
      const di = (py * dst.width + px) * 4;
      dst.data[di] = Math.round(src.data[si] * af + dst.data[di] * (1 - af));
      dst.data[di + 1] = Math.round(src.data[si + 1] * af + dst.data[di + 1] * (1 - af));
      dst.data[di + 2] = Math.round(src.data[si + 2] * af + dst.data[di + 2] * (1 - af));
      dst.data[di + 3] = 255;
    }
  }
}

function makeSolidActorSprite(poseIdx, w = 88, h = 112) {
  const img = createImage(w, h, [0, 0, 0, 0]);
  const cx = Math.round(w / 2);
  const footY = h - 6;
  const stride = Math.round(Math.sin((poseIdx / 6) * Math.PI * 2) * 18);
  const bob = poseIdx % 2 === 0 ? 0 : -4;
  // Back & front legs (large pixel swing inside core ROI!)
  const l1 = cx - 10 + stride;
  const l2 = cx + 2 - stride;
  fillRect(img, l1, footY - 38 + bob, 11, 38, [44, 58, 96, 255]);
  fillRect(img, l2, footY - 38 + bob, 11, 38, [68, 92, 148, 255]);
  // Torso with bold alternating jacket flap/stripe so core ROI diff is unmistakable
  const stripeCol = poseIdx % 2 === 0 ? [242, 200, 74, 255] : [64, 214, 180, 255];
  fillRect(img, cx - 18, footY - 78 + bob, 36, 42, [202, 66, 62, 255]);
  fillRect(img, cx - 16 + (stride > 0 ? 6 : 0), footY - 68 + bob, 16, 18, stripeCol);
  // Head
  fillRect(img, cx - 13, footY - 102 + bob, 26, 24, [238, 206, 178, 255]);
  fillRect(img, cx - 13, footY - 102 + bob, 26, 8, [34, 40, 56, 255]);
  return img;
}

// =============================================================================
// K1 — pilot2d anim sheet-ingest (frames + parts + JPG + negative cases)
// =============================================================================

test('K1a: sheet-ingest PNG 2x3 with flood+clean-pockets, trim-height-lock, bottom-center lock, APNGs, and schema validate', () => {
  const tmp = makeTempDir('pilot2d-p6-k1-');
  try {
    const bg = [143, 166, 154, 255];
    const cols = 3;
    const rows = 2;
    const cw = 140;
    const ch = 140;
    const sheet = createImage(cols * cw, rows * ch, bg);
    const scales = [0.90, 1.08, 0.96, 1.10, 0.92, 1.02];
    for (let i = 0; i < 6; i += 1) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      drawWalkerPose(sheet, col * cw, row * ch, cw, ch, i, {
        scale: scales[i],
        bgColor: bg,
        includePocket: true,
      });
    }
    const sheetPath = path.join(tmp, 'runner_2x3.png');
    const outDir = path.join(tmp, 'out');
    fs.writeFileSync(sheetPath, encodePng(sheet));

    const res = runCli([
      'anim', 'sheet-ingest',
      '--in', sheetPath,
      '--grid', '3x2',
      '--out', outDir,
      '--matte', 'flood',
      '--key-color', '#8FA69A',
      '--tolerance', '24',
      '--feather', '18',
      '--clean-pockets',
      '--trim-height-lock',
      '--anchor', 'bottom-center',
      '--fps', '10',
      '--name', 'runner',
      '--treadmill-speed', '120',
      '--json',
    ]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.mode, 'frames');
    assert.equal(report.frameCount, 6);
    assert.ok(report.footYDriftPx <= 1.0, `footYDriftPx ${report.footYDriftPx} > 1.0`);
    assert.ok(report.scaleJitterPct <= 3.0, `scaleJitterPct ${report.scaleJitterPct} > 3.0`);
    assert.ok(report.maxHaloPct <= 2.5, `maxHaloPct ${report.maxHaloPct} > 2.5`);
    assert.ok(report.cleanedPocketCount >= 1, `expected cleaned pockets >= 1, got ${report.cleanedPocketCount}`);
    assert.doesNotMatch(res.stdout, /\/Users\//);

    // Artifacts exist and are valid
    for (let i = 0; i < 6; i += 1) {
      assert.ok(fs.existsSync(path.join(outDir, `frames/f0${i}.png`)));
    }
    const strip = decodePng(fs.readFileSync(path.join(outDir, 'runner_strip.png')));
    assert.equal(strip.width, report.cellSize[0] * 6);
    assert.equal(strip.height, report.cellSize[1]);
    const tres = fs.readFileSync(path.join(outDir, 'runner.tres'), 'utf8');
    assert.match(tres, /type="SpriteFrames"/);
    assert.match(tres, /runner_strip\.png/);
    assert.match(tres, /"speed": 10/);
    assert.match(tres, /"loop": true/);

    verifyApngBuffer(fs.readFileSync(path.join(outDir, 'runner_preview.apng')), 6);
    verifyApngBuffer(fs.readFileSync(path.join(outDir, 'runner_treadmill.apng')), 6);

    const valRes = runCli(['validate', 'sheet-ingest-report', path.join(outDir, 'sheet-ingest-report.json'), '--json']);
    assert.equal(valRes.status, 0, valRes.stdout + valRes.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('K1b: sheet-ingest decodes JPEG 2x4 grid with --slice-frames and --no-loop', () => {
  const tmp = makeTempDir('pilot2d-p6-k1jpg-');
  try {
    const bg = [245, 245, 245, 255];
    const sheet = createImage(4 * 96, 2 * 96, bg);
    for (let i = 0; i < 8; i += 1) {
      drawWalkerPose(sheet, (i % 4) * 96, Math.floor(i / 4) * 96, 96, 96, i, {
        scale: 0.92 + (i % 3) * 0.06,
        bgColor: bg,
        includePocket: false,
      });
    }
    const pngPath = path.join(tmp, 'src.png');
    const jpgPath = path.join(tmp, 'src_2x4.jpg');
    fs.writeFileSync(pngPath, encodePng(sheet));

    const enc = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', pngPath, '-q:v', '2', jpgPath], {
      shell: false,
    });
    if (enc.error || enc.status !== 0) {
      return; // Skip only if ffmpeg missing
    }

    const outDir = path.join(tmp, 'out-jpg');
    const res = runCli([
      'anim', 'sheet-ingest',
      '--in', jpgPath,
      '--grid', '4x2',
      '--slice-frames', '0..2,5',
      '--out', outDir,
      '--matte', 'flood',
      '--trim-height-lock',
      '--no-loop',
      '--name', 'burst',
      '--json',
    ]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.sourceExt, '.jpg');
    assert.ok(['ffmpeg', 'sips'].includes(report.decodeBackend));
    assert.deepEqual(report.selectedFrames, [0, 1, 2, 5]);
    assert.equal(report.frameCount, 4);
    assert.equal(report.loop, false);
    assert.ok(report.footYDriftPx <= 1.0);
    assert.ok(report.scaleJitterPct <= 3.0);
    const tres = fs.readFileSync(path.join(outDir, 'burst.tres'), 'utf8');
    assert.match(tres, /"loop": false/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('K1c: sheet-ingest --mode parts slices anatomy cutout parts with independent tight bounds and inferred pivots', () => {
  const tmp = makeTempDir('pilot2d-p6-k1parts-');
  try {
    const bg = [143, 166, 154, 255];
    const sheet = createImage(3 * 120, 2 * 120, bg);
    // Distinct part silhouettes & sizes (NO cross-part height normalization!)
    fillRect(sheet, 28, 34, 64, 52, [196, 68, 62, 255]); // torso (large wide)
    fillRect(sheet, 120 + 38, 38, 44, 42, [238, 206, 178, 255]); // head
    fillRect(sheet, 240 + 50, 22, 20, 74, [44, 58, 92, 255]); // limb_fl (tall thin)
    fillRect(sheet, 50, 120 + 28, 18, 62, [34, 44, 72, 255]); // limb_bl (shorter thin)
    fillRect(sheet, 120 + 20, 120 + 52, 80, 18, [212, 146, 56, 255]); // tail (wide flat)
    fillRect(sheet, 240 + 48, 120 + 42, 24, 34, [186, 134, 86, 255]); // ear (small)

    const sheetPath = path.join(tmp, 'anatomy_parts.png');
    const outDir = path.join(tmp, 'parts-out');
    fs.writeFileSync(sheetPath, encodePng(sheet));

    const res = runCli([
      'anim', 'sheet-ingest',
      '--in', sheetPath,
      '--grid', '3x2',
      '--mode', 'parts',
      '--part-names', 'torso,head,limb_fl,limb_bl,tail,ear',
      '--matte', 'flood',
      '--key-color', '#8FA69A',
      '--out', outDir,
      '--name', 'puppet',
      '--json',
    ]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.mode, 'parts');
    assert.equal(report.parts.length, 6);
    assert.doesNotMatch(res.stdout, /\/Users\//);

    const byName = new Map(report.parts.map((p) => [p.name, p]));
    assert.deepEqual(byName.get('torso').pivotNorm, [0.5, 0.5]);
    assert.deepEqual(byName.get('head').pivotNorm, [0.5, 0.85]);
    assert.deepEqual(byName.get('limb_fl').pivotNorm, [0.5, 0.15]);
    assert.deepEqual(byName.get('limb_bl').pivotNorm, [0.5, 0.15]);
    assert.deepEqual(byName.get('tail').pivotNorm, [0.12, 0.5]);
    assert.deepEqual(byName.get('ear').pivotNorm, [0.5, 0.85]);

    // Verify independent tight trim with 4px padding (no cross-part height distortion!)
    assert.deepEqual(byName.get('torso').size, [72, 60]);
    assert.deepEqual(byName.get('limb_fl').size, [28, 82]);
    assert.deepEqual(byName.get('tail').size, [88, 26]);
    assert.ok(fs.existsSync(path.join(outDir, 'parts-contact-sheet.png')));
    assert.ok(fs.existsSync(path.join(outDir, 'parts-manifest.json')));

    const valRes = runCli(['validate', 'sheet-ingest-report', path.join(outDir, 'sheet-ingest-report.json'), '--json']);
    assert.equal(valRes.status, 0, valRes.stdout + valRes.stderr);
    assert.equal(validateSheetIngestReport(report).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('K1d: sheet-ingest parser guards and error exit codes', () => {
  assert.throws(() => parseSheetGridSpec('0x3'), /USAGE_ERROR|cols/);
  assert.throws(() => parseSheetGridSpec('9x9'), /total cells|max/);
  assert.throws(() => parseSliceFramesSpec('3..1', 6), /range/);
  assert.throws(() => parseSliceFramesSpec('0,0', 6), /Duplicate/);
  assert.throws(() => parseSliceFramesSpec('0..9', 6), /out of bounds/);
  assert.deepEqual(inferPartPivotNorm('rear_leg'), [0.5, 0.15]);
  assert.deepEqual(inferPartPivotNorm('head_alt'), [0.5, 0.85]);
  assert.deepEqual(inferPartPivotNorm('tail_tip'), [0.12, 0.5]);
  assert.deepEqual(inferPartPivotNorm('chest'), [0.5, 0.5]);

  const tmp = makeTempDir('pilot2d-p6-k1err-');
  try {
    // Empty cell -> exit 1
    const emptyPath = path.join(tmp, 'empty.png');
    fs.writeFileSync(emptyPath, encodePng(createImage(128, 64, [255, 255, 255, 255])));
    const emptyRes = runCli(['anim', 'sheet-ingest', '--in', emptyPath, '--grid', '2x1', '--out', path.join(tmp, 'o1')]);
    assert.equal(emptyRes.status, 1);

    // Unsupported extension -> exit 2
    const txtPath = path.join(tmp, 'bad.txt');
    fs.writeFileSync(txtPath, 'not an image');
    const txtRes = runCli(['anim', 'sheet-ingest', '--in', txtPath, '--grid', '1x1', '--out', path.join(tmp, 'o2')]);
    assert.equal(txtRes.status, 2);

    // Symlink input -> exit 2
    const linkPath = path.join(tmp, 'link.png');
    fs.symlinkSync(emptyPath, linkPath);
    const linkRes = runCli(['anim', 'sheet-ingest', '--in', linkPath, '--grid', '1x1', '--out', path.join(tmp, 'o3')]);
    assert.equal(linkRes.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =============================================================================
// K2 — pilot2d anim audit-motion (background-immune STATIC_SPRITE_SLIDE)
// =============================================================================

test('K2a: audit-motion catches frozen static PNG sliding on textured scrolling floor as STATIC_SPRITE_SLIDE (exit 1)', () => {
  const tmp = makeTempDir('pilot2d-p6-k2fail-');
  try {
    const framesDir = path.join(tmp, 'frames');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(framesDir, { recursive: true });
    const frozenActor = makeSolidActorSprite(0);
    const boxes = [];
    for (let i = 0; i < 6; i += 1) {
      const scene = drawTexturedFloorScene(420, 240, i * 18);
      const ax = 48 + i * 28; // +140px total displacement
      const ay = 78;
      compositeActorOpaque(scene, frozenActor, ax, ay);
      const fname = `frame_${String(i).padStart(2, '0')}.png`;
      fs.writeFileSync(path.join(framesDir, fname), encodePng(scene));
      // Generous box capturing scrolling textured floor in bottom & side corners!
      boxes.push({ frame: fname, actor: 'player', x: ax - 14, y: ay - 6, w: frozenActor.width + 28, h: frozenActor.height + 24 });
    }
    const boxesPath = path.join(tmp, 'boxes.json');
    fs.writeFileSync(boxesPath, JSON.stringify({ boxes }, null, 2));

    const res = runCli([
      'anim', 'audit-motion',
      '--frames-dir', framesDir,
      '--actor-boxes', boxesPath,
      '--out', outDir,
      '--fps', '10',
      '--json',
    ]);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.findings[0].code, 'STATIC_SPRITE_SLIDE');
    assert.ok(report.actors[0].cumulativeDisplacementPx >= 24);
    assert.ok(report.actors[0].medianCoreDiffPct < 2.5);
    assert.ok(
      report.actors[0].medianFullBoxDiffPct > report.actors[0].medianCoreDiffPct,
      'fullBoxDiffPct should show textured floor noise masked out by core ROI',
    );
    assert.doesNotMatch(res.stdout, /\/Users\//);

    assert.ok(fs.existsSync(path.join(outDir, 'motion-filmstrip.png')));
    verifyApngBuffer(fs.readFileSync(path.join(outDir, 'motion-showcase.apng')), 6);

    const valRes = runCli(['validate', 'motion-audit-report', path.join(outDir, 'motion-audit-report.json'), '--json']);
    assert.equal(valRes.status, 0, valRes.stdout + valRes.stderr);
    assert.equal(validateMotionAuditReport(report).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('K2b: audit-motion passes real multi-frame animated walk across same textured scrolling floor (exit 0)', () => {
  const tmp = makeTempDir('pilot2d-p6-k2pass-');
  try {
    const framesDir = path.join(tmp, 'frames');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(framesDir, { recursive: true });
    const boxes = [];
    for (let i = 0; i < 6; i += 1) {
      const scene = drawTexturedFloorScene(420, 240, i * 18);
      const actor = makeSolidActorSprite(i);
      const ax = 48 + i * 28;
      const ay = 78;
      compositeActorOpaque(scene, actor, ax, ay);
      fs.writeFileSync(path.join(framesDir, `f0${i}.png`), encodePng(scene));
      boxes.push({ frame: i, actor: 'player', x: ax - 14, y: ay - 6, w: actor.width + 28, h: actor.height + 24 });
    }
    const boxesPath = path.join(tmp, 'boxes.json');
    fs.writeFileSync(boxesPath, JSON.stringify(boxes, null, 2)); // flat array format

    const res = runCli([
      'anim', 'audit-motion',
      '--frames-dir', framesDir,
      '--actor-boxes', boxesPath,
      '--out', outDir,
      '--fps', '10',
      '--json',
    ]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.findings.length, 0);
    assert.ok(report.actors[0].medianCoreDiffPct >= 2.5);
    verifyApngBuffer(fs.readFileSync(path.join(outDir, 'motion-showcase.apng')), 6);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('K2c: audit-motion rejects symlinks and malformed inputs with exit 2', () => {
  const tmp = makeTempDir('pilot2d-p6-k2err-');
  try {
    const framesDir = path.join(tmp, 'frames');
    fs.mkdirSync(framesDir, { recursive: true });
    const imgBuf = encodePng(createImage(64, 64, [20, 20, 20, 255]));
    const f0 = path.join(framesDir, 'f0.png');
    fs.writeFileSync(f0, imgBuf);
    const linkFrame = path.join(framesDir, 'f1.png');
    fs.symlinkSync(f0, linkFrame);
    const boxesPath = path.join(tmp, 'boxes.json');
    fs.writeFileSync(boxesPath, JSON.stringify([{ frame: 0, actor: 'a', x: 0, y: 0, w: 32, h: 32 }]));

    const symRes = runCli(['anim', 'audit-motion', '--frames-dir', framesDir, '--actor-boxes', boxesPath, '--out', path.join(tmp, 'o1')]);
    assert.equal(symRes.status, 2);

    fs.unlinkSync(linkFrame);
    const fewRes = runCli(['anim', 'audit-motion', '--frames-dir', framesDir, '--actor-boxes', boxesPath, '--out', path.join(tmp, 'o2')]);
    assert.equal(fewRes.status, 2);

    fs.writeFileSync(path.join(framesDir, 'f1.png'), imgBuf);
    const linkBoxes = path.join(tmp, 'boxes-link.json');
    fs.symlinkSync(boxesPath, linkBoxes);
    const symBoxesRes = runCli(['anim', 'audit-motion', '--frames-dir', framesDir, '--actor-boxes', linkBoxes, '--out', path.join(tmp, 'o3')]);
    assert.equal(symBoxesRes.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =============================================================================
// K3 — Godot 4 Living Performance Runtime (scaffold + live headless smoke)
// =============================================================================

test('K3: pilot2d init copies locomotion_2d.gd, secondary_motion_2d.gd, quadruped_rig_2d.gd and passes live headless Godot smoke', () => {
  const tmp = makeTempDir('pilot2d-p6-k3-');
  try {
    const projDir = path.join(tmp, 'proj');
    const initRes = runCli(['init', projDir, '--template', 'godot4-2d', '--json']);
    assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);

    for (const rel of [
      'scripts/pilot2d_feel/locomotion_2d.gd',
      'scripts/pilot2d_feel/secondary_motion_2d.gd',
      'scripts/pilot2d_feel/quadruped_rig_2d.gd',
    ]) {
      const full = path.join(projDir, rel);
      assert.ok(fs.existsSync(full), `Missing scaffolded script ${rel}`);
      const content = fs.readFileSync(full, 'utf8');
      assert.doesNotMatch(content, /remove_child\s*\(/, `${rel} must not call synchronous remove_child()`);
    }

    const godot = tryLocateGodot();
    if (!godot) {
      return; // Clean headless Ubuntu CI without Godot binary: scaffold checks passed
    }

    // 1. Headless preflight-only check
    const preflightRes = runCli([
      'verify',
      '--project', projDir,
      '--script', path.join(projDir, 'pilot2d/demo-replay.json'),
      '--gate', path.join(projDir, 'pilot2d/demo-gate.json'),
      '--preflight-only',
      '--json',
    ]);
    assert.equal(preflightRes.status, 0, preflightRes.stdout + preflightRes.stderr);

    // 2. Live headless behavioral smoke instantiating all three runtime classes
    const smokeScript = `extends SceneTree

var _footstep_hits: Array[String] = []
var _planted_limbs: Array[String] = []
var _jump_landed_count: int = 0
var _quad_landed_count: int = 0

func _on_footstep(anim_name: String, frame_idx: int, _pos: Vector2) -> void:
	_footstep_hits.append("%s:%d" % [anim_name, frame_idx])

func _on_landed(_pos: Vector2) -> void:
	_jump_landed_count += 1

func _on_planted(limb_name: String, _pos: Vector2) -> void:
	_planted_limbs.append(limb_name)

func _on_quad_landed(_pos: Vector2) -> void:
	_quad_landed_count += 1

func _init() -> void:
	var root := Node2D.new()
	get_root().add_child(root)

	# --- Pilot2DLocomotion2D ---
	var loco_script := load("res://scripts/pilot2d_feel/locomotion_2d.gd")
	var loco = loco_script.new()
	var visual := Node2D.new()
	var spr := AnimatedSprite2D.new()
	var sf := SpriteFrames.new()
	sf.add_animation("idle")
	sf.add_animation("walk")
	sf.add_animation("run")
	for _i in range(4):
		sf.add_frame("walk", ImageTexture.new())
	sf.add_frame("idle", ImageTexture.new())
	sf.add_frame("run", ImageTexture.new())
	spr.sprite_frames = sf
	var shadow := Node2D.new()
	visual.add_child(spr)
	root.add_child(shadow)
	root.add_child(visual)
	root.add_child(loco)

	var foot_frames: Array[int] = [1, 3]
	loco.bind(spr, shadow, visual)
	loco.set_footstep_frames("walk", foot_frames)
	loco.footstep_frame_hit.connect(_on_footstep)
	loco.jump_landed.connect(_on_landed)

	loco.update_locomotion(Vector2(180.0, 0.0), 0.016)
	assert(String(spr.animation) == "run", "Should switch to run")
	loco.update_locomotion(Vector2(100.0, 0.0), 0.016)
	assert(String(spr.animation) == "walk", "Should switch to walk")
	assert(spr.speed_scale > 0.7 and spr.speed_scale < 1.0, "Proportional speed scale")
	for f_idx in range(4):
		spr.frame = f_idx
		loco.update_locomotion(Vector2(120.0, 0.0), 0.016)
	assert(_footstep_hits.size() == 2, "Expected 2 footstep hits, got %d" % _footstep_hits.size())
	assert(_footstep_hits[0] == "walk:1" and _footstep_hits[1] == "walk:3", "Exact frame indices required")

	loco.start_arc_jump(Vector2(0, 0), Vector2(120, 0), 80.0, 0.40, 0.08)
	assert(loco.get_jump_phase() == "CROUCH", "Should start in CROUCH")
	var mid_scale: float = 1.0
	for _s in range(40):
		var st: Dictionary = loco.step_jump(0.02)
		if st["phase"] == "AIRBORNE" and float(st["height"]) > 50.0:
			mid_scale = minf(mid_scale, shadow.scale.x)
	assert(mid_scale < 0.75, "Shadow must shrink with height")
	assert(_jump_landed_count == 1, "jump_landed must fire once")

	# --- Pilot2DSecondaryMotion2D ---
	var sec_script := load("res://scripts/pilot2d_feel/secondary_motion_2d.gd")
	var sec = sec_script.new()
	var cape := Node2D.new()
	root.add_child(cape)
	root.add_child(sec)
	sec.register_part(cape, { "stiffness": 180.0, "damping": 14.0, "velocity_lag": 0.0025 })
	for _s in range(12):
		sec.step(Vector2(240.0, 0.0), 0.016)
	assert(absf(cape.rotation) > 0.05, "Secondary part must lag behind velocity")

	# --- Pilot2DQuadrupedRig ---
	var quad_script := load("res://scripts/pilot2d_feel/quadruped_rig_2d.gd")
	var quad = quad_script.new()
	var q_body := Node2D.new()
	var q_shadow := Node2D.new()
	var fl := Node2D.new()
	var fr := Node2D.new()
	var bl := Node2D.new()
	var br := Node2D.new()
	var t0 := Node2D.new()
	var t1 := Node2D.new()
	var e0 := Node2D.new()
	for n in [q_body, q_shadow, fl, fr, bl, br, t0, t1, e0, quad]:
		root.add_child(n)
	var tail_nodes: Array[Node2D] = [t0, t1]
	var ear_nodes: Array[Node2D] = [e0]
	quad.bind_limbs({ "fl": fl, "fr": fr, "bl": bl, "br": br }, q_body, q_shadow)
	quad.bind_tail_chain(tail_nodes, { "wave_hz": 2.4, "wave_amp_deg": 16.0 })
	quad.bind_ears(ear_nodes, { "sway_hz": 1.9, "sway_amp_deg": 9.0 })
	quad.footstep_planted.connect(_on_planted)
	quad.jump_landed.connect(_on_quad_landed)
	quad.set_gait_preset("trot")
	for _s in range(60):
		quad.update_gait(Vector2(180.0, 0.0), 0.016)
	assert(_planted_limbs.size() >= 4, "Expected >= 4 limb touchdowns in ~1s trot")
	assert(absf(t1.rotation - t0.rotation) > 0.001 or absf(t0.rotation) > 0.001, "Tail S-wave must animate")
	quad.start_arc_jump(Vector2(0, 0), Vector2(100, 0), 70.0, 0.36, 0.06)
	for _s in range(40):
		quad.step_jump(0.02)
	assert(_quad_landed_count == 1, "Quad jump_landed must fire once")

	# P1-2 & P2-3: Free limb, tail segment, ear, and shadow mid-simulation + pass NAN/INF velocity
	loco.update_locomotion(Vector2(NAN, INF), 0.016)
	sec.step(Vector2(NAN, INF), 0.016)
	assert(is_finite(cape.rotation), "Secondary rotation must stay finite after NAN/INF velocity")
	fl.free()
	t0.free()
	e0.free()
	q_shadow.free()
	for _s in range(10):
		quad.update_gait(Vector2(NAN, INF), 0.016)
		quad.update_gait(Vector2(180.0, 0.0), 0.016)
	assert(is_finite(fr.rotation) and is_finite(t1.rotation), "Remaining rig parts must stay finite after freeing siblings")
	quad.start_arc_jump(Vector2(0, 0), Vector2(60, 0), 40.0, 0.24, 0.04)
	for _s in range(20):
		quad.step_jump(0.02)

	root.queue_free()
	print("PILOT2D_P6_GODOT_SMOKE_OK")
	quit(0)
`;
    const smokePath = path.join(projDir, 'scripts/p6_smoke.gd');
    fs.writeFileSync(smokePath, smokeScript, 'utf8');

    const godotRes = spawnSync(
      godot.binary,
      ['--headless', '--audio-driver', 'Dummy', '--path', projDir, '--script', 'res://scripts/p6_smoke.gd'],
      { encoding: 'utf8', timeout: 30_000, shell: false },
    );
    assert.equal(godotRes.status, 0, godotRes.stdout + godotRes.stderr);
    assert.match(godotRes.stdout, /PILOT2D_P6_GODOT_SMOKE_OK/);
    assert.equal(godotRes.stderr.trim().includes('SCRIPT ERROR'), false, godotRes.stderr);
    assert.equal(godotRes.stderr.trim().includes('ERROR:'), false, godotRes.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =============================================================================
// K4 — Opaque Screenshot Classification in aesthetic-audit.mjs
// =============================================================================

test('K4: aesthetic audit auto-classifies opaque viewport PNGs (>= 640x360) as screenshots while keeping small opaque tiles as sprites', () => {
  const tmp = makeTempDir('pilot2d-p6-k4-');
  try {
    const shotDir = path.join(tmp, 'shots');
    const outFail = path.join(tmp, 'out-fail');
    fs.mkdirSync(shotDir, { recursive: true });
    // Opaque 1280x720 screenshot with dead-black top 25% band
    const badShot = createImage(1280, 720, [96, 128, 160, 255]);
    fillRect(badShot, 0, 0, 1280, 220, [2, 3, 4, 255]);
    fs.writeFileSync(path.join(shotDir, 'capture_01.png'), encodePng(badShot));

    const failRes = runCli(['aesthetic', 'audit', '--input', shotDir, '--out', outFail, '--json']);
    assert.equal(failRes.status, 1, failRes.stdout + failRes.stderr);
    const failReport = JSON.parse(failRes.stdout);
    assert.equal(failReport.summary.screenshotsChecked, 1);
    assert.equal(failReport.summary.spritesChecked, 0);
    assert.equal(failReport.metrics[0].category, 'screenshot');
    assert.equal(failReport.findings[0].code, 'AESTHETIC_TOP_VOID_RATIO');
    assert.ok(fs.existsSync(path.join(outFail, 'aesthetic-zoom-400.png')));

    // Opaque 64x64 small tile stays category "sprite" and exits 0
    const tilePath = path.join(tmp, 'opaque_tile.png');
    fs.writeFileSync(tilePath, encodePng(createImage(64, 64, [4, 4, 4, 255])));
    const tileRes = runCli(['aesthetic', 'audit', '--input', tilePath, '--json']);
    assert.equal(tileRes.status, 0, tileRes.stdout + tileRes.stderr);
    const tileReport = JSON.parse(tileRes.stdout);
    assert.equal(tileReport.summary.screenshotsChecked, 0);
    assert.equal(tileReport.summary.spritesChecked, 1);
    assert.equal(tileReport.metrics[0].category, 'sprite');

    // --as-screenshots forces classification even for transparent/small PNG
    const forcedRes = runCli(['aesthetic', 'audit', '--input', tilePath, '--as-screenshots', '--json']);
    assert.equal(forcedRes.status, 1, forcedRes.stdout + forcedRes.stderr);
    const forcedReport = JSON.parse(forcedRes.stdout);
    assert.equal(forcedReport.summary.screenshotsChecked, 1);
    assert.equal(forcedReport.findings[0].code, 'AESTHETIC_TOP_VOID_RATIO');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =============================================================================
// Rework #1 Regressions — P1-1 multi-actor same-Y-band, P2-1 diagonal scroll, P2-2 OOB box
// =============================================================================

test('P1-1: multi-actor same-Y-band flags only frozen sliding sprite while animated walker passes', () => {
  const tmp = makeTempDir('pilot2d-p6-p11-');
  try {
    const framesDir = path.join(tmp, 'frames');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(framesDir, { recursive: true });
    const frozenActor = makeSolidActorSprite(0);
    const boxes = [];
    for (let i = 0; i < 6; i += 1) {
      // Wide textured floor with BOTH actors on exact same Y-band (ay=78)
      const scene = drawTexturedFloorScene(680, 240, i * 16);
      const sx = 40 + i * 28; // sliding actor on the left
      const wx = 340 + i * 28; // animated walker on the right (same Y-band!)
      const ay = 78;
      compositeActorOpaque(scene, frozenActor, sx, ay);
      compositeActorOpaque(scene, makeSolidActorSprite(i), wx, ay);
      fs.writeFileSync(path.join(framesDir, `f0${i}.png`), encodePng(scene));
      boxes.push({ frame: i, actor: 'slider', x: sx - 14, y: ay - 6, w: frozenActor.width + 28, h: frozenActor.height + 24 });
      boxes.push({ frame: i, actor: 'walker', x: wx - 14, y: ay - 6, w: frozenActor.width + 28, h: frozenActor.height + 24 });
    }
    const boxesPath = path.join(tmp, 'boxes.json');
    fs.writeFileSync(boxesPath, JSON.stringify({ boxes }));

    const res = runCli([
      'anim', 'audit-motion',
      '--frames-dir', framesDir,
      '--actor-boxes', boxesPath,
      '--out', outDir,
      '--json',
    ]);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0].actor, 'slider');
    assert.equal(report.findings[0].code, 'STATIC_SPRITE_SLIDE');
    const byActor = new Map(report.actors.map((a) => [a.actor, a]));
    assert.equal(byActor.get('slider').status, 'fail');
    assert.ok(byActor.get('slider').medianCoreDiffPct < 2.5);
    assert.equal(byActor.get('walker').status, 'pass');
    assert.ok(byActor.get('walker').medianCoreDiffPct >= 2.5);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P2-1 & P2-2: diagonal scrolling background still triggers STATIC_SPRITE_SLIDE; out-of-bounds/tiny-overlap boxes exit 2', () => {
  const tmp = makeTempDir('pilot2d-p6-p21-');
  try {
    const framesDir = path.join(tmp, 'frames-diag');
    const outDir = path.join(tmp, 'out-diag');
    fs.mkdirSync(framesDir, { recursive: true });
    const frozenActor = makeSolidActorSprite(0);
    const boxes = [];
    for (let i = 0; i < 6; i += 1) {
      const img = createImage(420, 260, [28, 34, 48, 255]);
      // Diagonally scrolling textured tile pattern covering entire scene (dx=-12, dy=-8 per frame)
      for (let y = 0; y < img.height; y += 1) {
        const wy = y + i * 8;
        for (let x = 0; x < img.width; x += 1) {
          const wx = x + i * 12;
          const edge = wx % 16 === 0 || wy % 16 === 0;
          const chk = (Math.floor(wx / 16) + Math.floor(wy / 16)) % 2 === 0;
          const r = edge ? 30 : (chk ? 104 : 62);
          const g = edge ? 28 : (chk ? 96 : 58);
          const b = edge ? 26 : (chk ? 84 : 54);
          setPixel(img, x, y, r, g, b, 255);
        }
      }
      const ax = 48 + i * 28;
      const ay = 78;
      compositeActorOpaque(img, frozenActor, ax, ay);
      fs.writeFileSync(path.join(framesDir, `f0${i}.png`), encodePng(img));
      boxes.push({ frame: i, actor: 'player', x: ax - 14, y: ay - 6, w: frozenActor.width + 28, h: frozenActor.height + 24 });
    }
    const boxesPath = path.join(tmp, 'diag-boxes.json');
    fs.writeFileSync(boxesPath, JSON.stringify({ boxes }));

    const diagRes = runCli([
      'anim', 'audit-motion',
      '--frames-dir', framesDir,
      '--actor-boxes', boxesPath,
      '--out', outDir,
      '--json',
    ]);
    assert.equal(diagRes.status, 1, diagRes.stdout + diagRes.stderr);
    const diagReport = JSON.parse(diagRes.stdout);
    assert.equal(diagReport.findings[0].code, 'STATIC_SPRITE_SLIDE');
    assert.ok(diagReport.actors[0].medianCoreDiffPct < 2.5);

    // P2-2: Out-of-bounds / sub-4x4 overlap box must exit 2
    const oobBoxes = [
      { frame: 0, actor: 'ghost', x: 900, y: 900, w: 64, h: 64 },
      { frame: 1, actor: 'ghost', x: 920, y: 900, w: 64, h: 64 },
    ];
    const oobPath = path.join(tmp, 'oob.json');
    fs.writeFileSync(oobPath, JSON.stringify(oobBoxes));
    const oobRes = runCli(['anim', 'audit-motion', '--frames-dir', framesDir, '--actor-boxes', oobPath, '--out', path.join(tmp, 'out-oob')]);
    assert.equal(oobRes.status, 2);

    const tinyBoxes = [
      { frame: 0, actor: 'tiny', x: 418, y: 258, w: 20, h: 20 }, // 2x2 overlap
      { frame: 1, actor: 'tiny', x: 418, y: 258, w: 20, h: 20 },
    ];
    const tinyPath = path.join(tmp, 'tiny.json');
    fs.writeFileSync(tinyPath, JSON.stringify(tinyBoxes));
    const tinyRes = runCli(['anim', 'audit-motion', '--frames-dir', framesDir, '--actor-boxes', tinyPath, '--out', path.join(tmp, 'out-tiny')]);
    assert.equal(tinyRes.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =============================================================================
// Rework #2 Regressions — Periodic multi-actor dst-box exclusion & 1px diagonal horizon
// =============================================================================

function drawPeriodicFloorScene(width, height, scrollX, period = 32) {
  const img = createImage(width, height, [28, 34, 48, 255]);
  const floorY = Math.floor(height * 0.56);
  for (let y = 0; y < floorY; y += 1) {
    const t = y / floorY;
    fillRect(img, 0, y, width, 1, [
      Math.round(30 + t * 22),
      Math.round(38 + t * 26),
      Math.round(56 + t * 30),
      255,
    ]);
  }
  for (let y = floorY; y < height; y += 1) {
    const localY = y - floorY;
    for (let x = 0; x < width; x += 1) {
      const wx = ((x + scrollX) % period + period) % period;
      const edge = wx === 0 || wx === Math.floor(period / 2) || localY % 16 === 0;
      const chk = (Math.floor(wx / (period / 2)) + Math.floor(localY / 16)) % 2 === 0;
      const ridge = (wx % 8 === 0) ? 18 : -8;
      const r = edge ? 24 : (chk ? 126 : 64) + ridge;
      const g = edge ? 24 : (chk ? 112 : 58) + ridge;
      const b = edge ? 28 : (chk ? 92 : 52) + ridge;
      setPixel(img, x, y, Math.max(0, Math.min(255, r)), Math.max(0, Math.min(255, g)), Math.max(0, Math.min(255, b)), 255);
    }
  }
  fillRect(img, 0, floorY, width, 3, [158, 142, 110, 255]);
  return img;
}

function drawHorizonDiagonalScene(width, height, scrollX, scrollY, horizonY = 132) {
  const img = createImage(width, height, [28, 36, 52, 255]);
  // Stationary sky above horizonY
  for (let y = 0; y < horizonY; y += 1) {
    const t = y / Math.max(1, horizonY);
    fillRect(img, 0, y, width, 1, [
      Math.round(28 + t * 18),
      Math.round(36 + t * 24),
      Math.round(56 + t * 26),
      255,
    ]);
  }
  // Sharp non-periodic textured floor below horizonY scrolling diagonally by (-scrollX, -scrollY)
  for (let y = horizonY; y < height; y += 1) {
    const wy = y + scrollY;
    for (let x = 0; x < width; x += 1) {
      const wx = x + scrollX;
      const edge = (Math.abs(wx) % 19 === 0) || (Math.abs(wy) % 17 === 0);
      const chk = (Math.floor(wx / 19) + Math.floor(wy / 17)) % 2 === 0;
      const grain = ((wx * 31 + wy * 17) & 31) - 16;
      const r = edge ? 26 : (chk ? 124 : 68) + grain;
      const g = edge ? 24 : (chk ? 110 : 60) + grain;
      const b = edge ? 24 : (chk ? 88 : 54) + grain;
      setPixel(img, x, y, Math.max(0, Math.min(255, r)), Math.max(0, Math.min(255, g)), Math.max(0, Math.min(255, b)), 255);
    }
  }
  fillRect(img, 0, horizonY, width, 2, [162, 146, 114, 255]);
  return img;
}

test('P1-1 RW2: 2-actor and 3-actor same-Y-band periodic floor (period=32, bgShift=-20,0) flags ONLY static_guy', () => {
  const tmp = makeTempDir('pilot2d-p6-rw2-p11-');
  try {
    const frozenActor = makeSolidActorSprite(0);
    for (const actorCount of [2, 3]) {
      const framesDir = path.join(tmp, `frames-${actorCount}`);
      const outDir = path.join(tmp, `out-${actorCount}`);
      fs.mkdirSync(framesDir, { recursive: true });
      const boxes = [];
      for (let i = 0; i < 6; i += 1) {
        // trueBgShift = (-20, 0) on period=32 textured floor -> alias at (+12, 0)
        const scene = drawPeriodicFloorScene(actorCount === 2 ? 560 : 760, 240, i * 20, 32);
        const ay = 78;
        const sx = 40 + i * 24;
        const wx = 260 + i * 24;
        compositeActorOpaque(scene, frozenActor, sx, ay);
        compositeActorOpaque(scene, makeSolidActorSprite(i), wx, ay);
        boxes.push({ frame: i, actor: 'static_guy', x: sx - 12, y: ay - 6, w: frozenActor.width + 24, h: frozenActor.height + 22 });
        boxes.push({ frame: i, actor: 'walk_guy', x: wx - 12, y: ay - 6, w: frozenActor.width + 24, h: frozenActor.height + 22 });
        if (actorCount === 3) {
          const ex = 480 + i * 24;
          compositeActorOpaque(scene, makeSolidActorSprite((i + 3) % 6), ex, ay);
          boxes.push({ frame: i, actor: 'npc_walk', x: ex - 12, y: ay - 6, w: frozenActor.width + 24, h: frozenActor.height + 22 });
        }
        fs.writeFileSync(path.join(framesDir, `f0${i}.png`), encodePng(scene));
      }
      const boxesPath = path.join(tmp, `boxes-${actorCount}.json`);
      fs.writeFileSync(boxesPath, JSON.stringify({ boxes }));

      const res = runCli([
        'anim', 'audit-motion',
        '--frames-dir', framesDir,
        '--actor-boxes', boxesPath,
        '--out', outDir,
        '--json',
      ]);
      assert.equal(res.status, 1, `actorCount=${actorCount}: ${res.stdout}${res.stderr}`);
      const report = JSON.parse(res.stdout);
      assert.equal(report.ok, false);
      assert.equal(report.findings.length, 1, `actorCount=${actorCount} should flag ONLY static_guy`);
      assert.equal(report.findings[0].actor, 'static_guy');
      assert.equal(report.findings[0].code, 'STATIC_SPRITE_SLIDE');
      const byActor = new Map(report.actors.map((a) => [a.actor, a]));
      assert.equal(byActor.get('static_guy').status, 'fail');
      assert.ok(byActor.get('static_guy').medianCoreDiffPct < 2.5, `static_guy medCore=${byActor.get('static_guy').medianCoreDiffPct}`);
      assert.equal(byActor.get('walk_guy').status, 'pass');
      assert.ok(byActor.get('walk_guy').medianCoreDiffPct >= 2.5, `walk_guy medCore=${byActor.get('walk_guy').medianCoreDiffPct}`);
      if (actorCount === 3) {
        assert.equal(byActor.get('npc_walk').status, 'pass');
        assert.ok(byActor.get('npc_walk').medianCoreDiffPct >= 2.5);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P2-1 RW2: exact 1px 2D shift + horizon split catches diag-16-4, diag-20-8, diag-neg-12-6, diag-odd-7-5 while passing animated walker', () => {
  const tmp = makeTempDir('pilot2d-p6-rw2-p21-');
  try {
    const frozenActor = makeSolidActorSprite(0);
    const cases = [
      { id: 'diag-16-4', sx: 16, sy: 4 },
      { id: 'diag-20-8', sx: 20, sy: 8 },
      { id: 'diag-neg-12-6', sx: -12, sy: 6 },
      { id: 'diag-odd-7-5', sx: 7, sy: 5 },
    ];
    for (const c of cases) {
      const framesDir = path.join(tmp, c.id);
      const outDir = path.join(tmp, `out-${c.id}`);
      fs.mkdirSync(framesDir, { recursive: true });
      const boxes = [];
      for (let i = 0; i < 6; i += 1) {
        const scene = drawHorizonDiagonalScene(440, 260, i * c.sx, i * c.sy, 132);
        const ax = 48 + i * 28;
        const ay = 78;
        compositeActorOpaque(scene, frozenActor, ax, ay);
        fs.writeFileSync(path.join(framesDir, `f0${i}.png`), encodePng(scene));
        boxes.push({ frame: i, actor: 'player', x: ax - 14, y: ay - 6, w: frozenActor.width + 28, h: frozenActor.height + 24 });
      }
      const boxesPath = path.join(tmp, `${c.id}.json`);
      fs.writeFileSync(boxesPath, JSON.stringify({ boxes }));

      const res = runCli([
        'anim', 'audit-motion',
        '--frames-dir', framesDir,
        '--actor-boxes', boxesPath,
        '--out', outDir,
        '--json',
      ]);
      assert.equal(res.status, 1, `${c.id}: ${res.stdout}${res.stderr}`);
      const report = JSON.parse(res.stdout);
      assert.equal(report.ok, false, `${c.id} must fail`);
      assert.equal(report.findings[0].code, 'STATIC_SPRITE_SLIDE', `${c.id} code`);
      assert.ok(report.actors[0].medianCoreDiffPct < 2.5, `${c.id} medCore=${report.actors[0].medianCoreDiffPct}`);
    }

    // Animated walker on diag-odd-7-5 fixed-Y horizon MUST pass exit 0
    const passDir = path.join(tmp, 'diag-odd-7-5-pass');
    fs.mkdirSync(passDir, { recursive: true });
    const passBoxes = [];
    for (let i = 0; i < 6; i += 1) {
      const scene = drawHorizonDiagonalScene(440, 260, i * 7, i * 5, 132);
      const ax = 48 + i * 28;
      const ay = 78;
      compositeActorOpaque(scene, makeSolidActorSprite(i), ax, ay);
      fs.writeFileSync(path.join(passDir, `f0${i}.png`), encodePng(scene));
      passBoxes.push({ frame: i, actor: 'walker', x: ax - 14, y: ay - 6, w: frozenActor.width + 28, h: frozenActor.height + 24 });
    }
    const passBoxPath = path.join(tmp, 'diag-odd-7-5-pass.json');
    fs.writeFileSync(passBoxPath, JSON.stringify({ boxes: passBoxes }));
    const passRes = runCli([
      'anim', 'audit-motion',
      '--frames-dir', passDir,
      '--actor-boxes', passBoxPath,
      '--out', path.join(tmp, 'out-diag-odd-pass'),
      '--json',
    ]);
    assert.equal(passRes.status, 0, passRes.stdout + passRes.stderr);
    const passReport = JSON.parse(passRes.stdout);
    assert.equal(passReport.ok, true);
    assert.equal(passReport.findings.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =============================================================================
// Rework #3 Regressions — Zero False Positives under Strict Dual Witness
// =============================================================================

function makeLegsOnlyActorSprite(poseIdx, w = 88, h = 112) {
  const img = createImage(w, h, [0, 0, 0, 0]);
  const cx = Math.round(w / 2);
  const footY = h - 6;
  const stride = Math.round(Math.sin((poseIdx / 6) * Math.PI * 2) * 16);
  // ONLY thin legs move; torso, emblem, and head are 100% static!
  fillRect(img, cx - 10 + stride, footY - 38, 10, 38, [44, 58, 96, 255]);
  fillRect(img, cx + 2 - stride, footY - 38, 10, 38, [68, 92, 148, 255]);
  fillRect(img, cx - 18, footY - 78, 36, 42, [202, 66, 62, 255]);
  fillRect(img, cx - 10, footY - 68, 16, 18, [242, 200, 74, 255]);
  fillRect(img, cx - 13, footY - 102, 26, 24, [238, 206, 178, 255]);
  fillRect(img, cx - 13, footY - 102, 26, 8, [34, 40, 56, 255]);
  return img;
}

test('RW3 FP-1: diag-neg-12-6 animated walker across fixed-Y horizon passes exit 0', () => {
  const tmp = makeTempDir('pilot2d-p6-rw3-diagneg-');
  try {
    const framesDir = path.join(tmp, 'frames');
    fs.mkdirSync(framesDir, { recursive: true });
    const boxes = [];
    for (let i = 0; i < 6; i += 1) {
      const scene = drawHorizonDiagonalScene(440, 260, i * -12, i * 6, 132);
      const actor = makeSolidActorSprite(i);
      const ax = 48 + i * 28;
      const ay = 78;
      compositeActorOpaque(scene, actor, ax, ay);
      fs.writeFileSync(path.join(framesDir, `f0${i}.png`), encodePng(scene));
      boxes.push({ frame: i, actor: 'fp_diag_neg_walker', x: ax - 14, y: ay - 6, w: actor.width + 28, h: actor.height + 24 });
    }
    const boxesPath = path.join(tmp, 'boxes.json');
    fs.writeFileSync(boxesPath, JSON.stringify({ boxes }));
    const res = runCli([
      'anim', 'audit-motion',
      '--frames-dir', framesDir,
      '--actor-boxes', boxesPath,
      '--out', path.join(tmp, 'out'),
      '--json',
    ]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.findings.length, 0);
    assert.ok(report.actors[0].medianCoreDiffPct >= 10, `expected healthy diff, got ${report.actors[0].medianCoreDiffPct}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('RW3 FP-2 & FP-3: legs-only animated walker passes on both periodic adjacent same-Y-band and diag-neg-12-6 horizon', () => {
  const tmp = makeTempDir('pilot2d-p6-rw3-legsonly-');
  try {
    // 1. Adjacent same-Y-band on periodic scrolling floor (two animated walkers -> exit 0, 0 findings!)
    const adjDir = path.join(tmp, 'adj');
    fs.mkdirSync(adjDir, { recursive: true });
    const adjBoxes = [];
    for (let i = 0; i < 6; i += 1) {
      const scene = drawPeriodicFloorScene(560, 240, i * 20, 32);
      const ay = 78;
      const a1 = makeSolidActorSprite((i + 2) % 6);
      const a2 = makeLegsOnlyActorSprite(i);
      compositeActorOpaque(scene, a1, 40 + i * 24, ay);
      compositeActorOpaque(scene, a2, 190 + i * 24, ay);
      adjBoxes.push({ frame: i, actor: 'buddy_walk', x: 28 + i * 24, y: ay - 6, w: a1.width + 24, h: a1.height + 22 });
      adjBoxes.push({ frame: i, actor: 'legs_only_walk', x: 178 + i * 24, y: ay - 6, w: a2.width + 24, h: a2.height + 22 });
      fs.writeFileSync(path.join(adjDir, `f0${i}.png`), encodePng(scene));
    }
    const adjBoxesPath = path.join(tmp, 'adj-boxes.json');
    fs.writeFileSync(adjBoxesPath, JSON.stringify({ boxes: adjBoxes }));
    const adjRes = runCli([
      'anim', 'audit-motion',
      '--frames-dir', adjDir,
      '--actor-boxes', adjBoxesPath,
      '--out', path.join(tmp, 'out-adj'),
      '--json',
    ]);
    assert.equal(adjRes.status, 0, adjRes.stdout + adjRes.stderr);
    const adjReport = JSON.parse(adjRes.stdout);
    assert.equal(adjReport.ok, true);
    assert.equal(adjReport.findings.length, 0);
    const byActor = new Map(adjReport.actors.map((a) => [a.actor, a]));
    assert.ok(byActor.get('legs_only_walk').medianCoreDiffPct >= 10);

    // 2. Legs-only animated walker on diag-neg-12-6 fixed-Y horizon -> exit 0
    const diagDir = path.join(tmp, 'diag-legs');
    fs.mkdirSync(diagDir, { recursive: true });
    const diagBoxes = [];
    for (let i = 0; i < 6; i += 1) {
      const scene = drawHorizonDiagonalScene(440, 260, i * -12, i * 6, 132);
      const a = makeLegsOnlyActorSprite(i);
      compositeActorOpaque(scene, a, 48 + i * 28, 78);
      diagBoxes.push({ frame: i, actor: 'legs_only_diag', x: 34 + i * 28, y: 72, w: a.width + 28, h: a.height + 24 });
      fs.writeFileSync(path.join(diagDir, `f0${i}.png`), encodePng(scene));
    }
    const diagBoxesPath = path.join(tmp, 'diag-legs.json');
    fs.writeFileSync(diagBoxesPath, JSON.stringify({ boxes: diagBoxes }));
    const diagRes = runCli([
      'anim', 'audit-motion',
      '--frames-dir', diagDir,
      '--actor-boxes', diagBoxesPath,
      '--out', path.join(tmp, 'out-diag-legs'),
      '--json',
    ]);
    assert.equal(diagRes.status, 0, diagRes.stdout + diagRes.stderr);
    const diagReport = JSON.parse(diagRes.stdout);
    assert.equal(diagReport.ok, true);
    assert.equal(diagReport.findings.length, 0);
    assert.ok(diagReport.actors[0].medianCoreDiffPct >= 10);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
