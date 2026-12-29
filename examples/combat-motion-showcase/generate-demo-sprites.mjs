#!/usr/bin/env node
/**
 * Zero-dependency pure-Node shaded 2D sprite rasterizer for the pilot2d MIT Combat Motion Showcase.
 *
 * Synthesizes two original, anti-aliased, ink-outlined 256x256 stylized action fighters:
 *   - Hero A (`hero`): Long-Blade Ronin (idle 4f, run 6f, slash 4f asymmetric +105px reach, parry 2f)
 *     plus `scarf-cutout-sage.png` (#8FA69A studio backdrop + white scarf for matte de-halo audit)
 *   - Hero B (`lancer`, when `--second-character` is passed): Polearm Lancer
 *     (idle 4f, run 6f, thrust 4f asymmetric +115px reach, guard 2f)
 *
 * License: MIT (100% procedurally generated original art, zero external assets)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createImage, encodePng } from '../../src/imaging/png.mjs';

const CELL = 256;
const FLOOR_Y = 232;
const ANCHOR_X = 128;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function mixRgb(a, b, t) {
  const k = clamp(t, 0, 1);
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
  ];
}

function blendPixel(img, x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height || a <= 0) return;
  const i = (y * img.width + x) * 4;
  const srcA = clamp(a, 0, 1);
  const dstA = img.data[i + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  img.data[i] = Math.round((r * srcA + img.data[i] * dstA * (1 - srcA)) / outA);
  img.data[i + 1] = Math.round((g * srcA + img.data[i + 1] * dstA * (1 - srcA)) / outA);
  img.data[i + 2] = Math.round((b * srcA + img.data[i + 2] * dstA * (1 - srcA)) / outA);
  img.data[i + 3] = Math.round(clamp(outA, 0, 1) * 255);
}

/**
 * Draw an anti-aliased shaded capsule between (x0, y0) and (x1, y1).
 * Includes directional top-left key-light shading + optional rim tint.
 */
function drawCapsule(img, x0, y0, x1, y1, r0, r1, baseColor, hiColor, shColor, alpha = 1.0) {
  const maxR = Math.max(r0, r1) + 2;
  const minX = Math.max(0, Math.floor(Math.min(x0, x1) - maxR));
  const maxX = Math.min(img.width - 1, Math.ceil(Math.max(x0, x1) + maxR));
  const minY = Math.max(0, Math.floor(Math.min(y0, y1) - maxR));
  const maxY = Math.min(img.height - 1, Math.ceil(Math.max(y0, y1) + maxR));
  const vx = x1 - x0;
  const vy = y1 - y0;
  const lenSq = vx * vx + vy * vy || 1e-6;

  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;
      const t = clamp(((px - x0) * vx + (py - y0) * vy) / lenSq, 0, 1);
      const cx = x0 + vx * t;
      const cy = y0 + vy * t;
      const dx = px - cx;
      const dy = py - cy;
      const dist = Math.hypot(dx, dy);
      const rad = r0 + (r1 - r0) * t;
      const cov = clamp(rad + 0.65 - dist, 0, 1);
      if (cov <= 0) continue;

      // Cel-shaded directional light from top-left (-0.55, -0.83)
      const invR = rad > 0.001 ? 1 / rad : 0;
      const nx = dx * invR;
      const ny = dy * invR;
      const ndotl = -0.55 * nx - 0.83 * ny;
      let col;
      if (ndotl > 0.38) {
        col = mixRgb(baseColor, hiColor, clamp((ndotl - 0.38) / 0.55, 0, 1));
      } else if (ndotl < -0.18) {
        col = mixRgb(baseColor, shColor, clamp((-0.18 - ndotl) / 0.65, 0, 1));
      } else {
        col = baseColor;
      }
      blendPixel(img, x, y, col[0], col[1], col[2], cov * alpha);
    }
  }
}

/**
 * Draw an anti-aliased shaded polygon (convex or simple concave) with vertical gradient + edge highlight.
 */
function drawPolygon(img, pts, topColor, bottomColor, hiRimColor = null, alpha = 1.0) {
  let minX = img.width - 1;
  let maxX = 0;
  let minY = img.height - 1;
  let maxY = 0;
  for (const [px, py] of pts) {
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  }
  const x0 = Math.max(0, Math.floor(minX - 1));
  const x1 = Math.min(img.width - 1, Math.ceil(maxX + 1));
  const y0 = Math.max(0, Math.floor(minY - 1));
  const y1 = Math.min(img.height - 1, Math.ceil(maxY + 1));
  const hSpan = Math.max(1, maxY - minY);

  const inside = (px, py) => {
    let hit = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
      const xi = pts[i][0];
      const yi = pts[i][1];
      const xj = pts[j][0];
      const yj = pts[j][1];
      if (((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-9) + xi)) {
        hit = !hit;
      }
    }
    return hit;
  };

  // 2x2 subpixel anti-aliasing for crisp silhouettes
  const offsets = [
    [0.25, 0.25],
    [0.75, 0.25],
    [0.25, 0.75],
    [0.75, 0.75],
  ];

  for (let y = y0; y <= y1; y += 1) {
    const gy = clamp((y + 0.5 - minY) / hSpan, 0, 1);
    const base = mixRgb(topColor, bottomColor, gy);
    for (let x = x0; x <= x1; x += 1) {
      let hits = 0;
      for (const [ox, oy] of offsets) {
        if (inside(x + ox, y + oy)) hits += 1;
      }
      if (hits === 0) continue;
      const cov = (hits / 4) * alpha;
      let col = base;
      if (hiRimColor && gy < 0.22) {
        col = mixRgb(base, hiRimColor, (0.22 - gy) / 0.22 * 0.72);
      }
      blendPixel(img, x, y, col[0], col[1], col[2], cov);
    }
  }
}

/**
 * Draw an anti-aliased tapered glowing blade/crescent slash arc.
 */
function drawSlashArc(img, cx, cy, radius, thickness, aStart, aEnd, coreRgb, glowRgb, alpha = 0.92) {
  const maxExt = radius + thickness + 10;
  const x0 = Math.max(2, Math.floor(cx - maxExt));
  const x1 = Math.min(img.width - 3, Math.ceil(cx + maxExt));
  const y0 = Math.max(2, Math.floor(cy - maxExt));
  const y1 = Math.min(img.height - 3, Math.ceil(cy + maxExt));
  const span = aEnd - aStart;
  if (Math.abs(span) < 0.05) return;

  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      const dist = Math.hypot(dx, dy);
      if (Math.abs(dist - radius) > thickness + 6) continue;
      let ang = Math.atan2(dy, dx);
      // Normalize angle into arc domain
      while (ang < Math.min(aStart, aEnd) - Math.PI) ang += Math.PI * 2;
      while (ang > Math.max(aStart, aEnd) + Math.PI) ang -= Math.PI * 2;
      const u = (ang - aStart) / span;
      if (u < 0 || u > 1) continue;
      const taper = Math.sin(u * Math.PI);
      const halfW = thickness * 0.5 * taper;
      const dEdge = Math.abs(dist - radius);
      const coreCov = clamp((halfW + 0.8 - dEdge) / Math.max(1.2, halfW * 0.55), 0, 1);
      const glowCov = clamp(1 - dEdge / Math.max(2, halfW + 5.5), 0, 1) * taper * 0.42;
      if (coreCov > 0.02) {
        const col = mixRgb(glowRgb, coreRgb, clamp(coreCov * 1.15, 0, 1));
        blendPixel(img, x, y, col[0], col[1], col[2], clamp(coreCov * alpha * (0.45 + 0.55 * taper), 0, 1));
      } else if (glowCov > 0.02) {
        blendPixel(img, x, y, glowRgb[0], glowRgb[1], glowRgb[2], glowCov * alpha);
      }
    }
  }
}

/**
 * Draw a crisp 4-point star glint (parry / blade tip flare).
 */
function drawStarFlare(img, cx, cy, size, coreRgb, glowRgb, alpha = 0.95) {
  const ext = Math.ceil(size + 3);
  const x0 = Math.max(2, Math.floor(cx - ext));
  const x1 = Math.min(img.width - 3, Math.ceil(cx + ext));
  const y0 = Math.max(2, Math.floor(cy - ext));
  const y1 = Math.min(img.height - 3, Math.ceil(cy + ext));
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const dx = Math.abs(x + 0.5 - cx);
      const dy = Math.abs(y + 0.5 - cy);
      const starD = Math.min(dx * 0.95 + dy * 4.2, dy * 0.95 + dx * 4.2);
      const coreD = Math.hypot(dx, dy);
      const starCov = clamp(1 - starD / size, 0, 1);
      const haloCov = clamp(1 - coreD / (size * 0.45), 0, 1) * 0.7;
      const a = Math.max(starCov, haloCov);
      if (a <= 0.03) continue;
      const col = mixRgb(glowRgb, coreRgb, clamp(a * 1.3, 0, 1));
      blendPixel(img, x, y, col[0], col[1], col[2], a * alpha);
    }
  }
}

/**
 * Add a crisp 2px morphological dark ink outline behind opaque pixels (graphic-novel silhouette).
 */
function addInkOutline(img, outlineRgb = [16, 19, 28], thickness = 2) {
  const w = img.width;
  const h = img.height;
  const out = createImage(w, h, [0, 0, 0, 0]);
  const offsets = [];
  for (let dy = -thickness; dy <= thickness; dy += 1) {
    for (let dx = -thickness; dx <= thickness; dx += 1) {
      if (dx === 0 && dy === 0) continue;
      if (dx * dx + dy * dy <= thickness * thickness + 0.5) {
        offsets.push([dx, dy, Math.hypot(dx, dy)]);
      }
    }
  }

  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      const srcA = img.data[i + 3];
      let maxNeighborA = 0;
      for (const [dx, dy, d] of offsets) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const na = img.data[(ny * w + nx) * 4 + 3];
        if (na > 24) {
          const weight = d <= 1.1 ? 1.0 : clamp(1.3 - (d - 1.0) * 0.65, 0.35, 1.0);
          const cand = na * weight;
          if (cand > maxNeighborA) maxNeighborA = cand;
        }
      }
      if (srcA >= 245) {
        out.data[i] = img.data[i];
        out.data[i + 1] = img.data[i + 1];
        out.data[i + 2] = img.data[i + 2];
        out.data[i + 3] = srcA;
      } else if (maxNeighborA > 0) {
        const oa = clamp(maxNeighborA / 255, 0, 1);
        const sa = srcA / 255;
        const compA = sa + oa * (1 - sa);
        out.data[i] = Math.round((img.data[i] * sa + outlineRgb[0] * oa * (1 - sa)) / compA);
        out.data[i + 1] = Math.round((img.data[i + 1] * sa + outlineRgb[1] * oa * (1 - sa)) / compA);
        out.data[i + 2] = Math.round((img.data[i + 2] * sa + outlineRgb[2] * oa * (1 - sa)) / compA);
        out.data[i + 3] = Math.round(clamp(compA, 0, 1) * 255);
      } else if (srcA > 0) {
        out.data[i] = img.data[i];
        out.data[i + 1] = img.data[i + 1];
        out.data[i + 2] = img.data[i + 2];
        out.data[i + 3] = srcA;
      }
    }
  }
  return out;
}

/**
 * Draw Hero A — Long-Blade Ronin (grounded boots, layered crimson haori, steel kasa hat, glowing katana).
 * Torso stays anchored near `ANCHOR_X` (128) while the katana extends +105px on active slash.
 */
function renderRoninFrame(pose) {
  const {
    bobY = 0,
    leanX = 0,
    leftFoot = [-14, 0],
    rightFoot = [15, 0],
    kneeBend = 4,
    cloakSway = 0,
    scarfLift = 0,
    swordAngle = -0.35,
    swordReach = 62,
    swordHandOffset = [14, -4],
    offHandOffset = [-12, 2],
    slashArc = null,
    parryFlare = null,
    visorGlow = 0.7,
  } = pose;

  const base = createImage(CELL, CELL, [0, 0, 0, 0]);
  const fx = createImage(CELL, CELL, [0, 0, 0, 0]);

  const hipX = ANCHOR_X + leanX * 0.4;
  const hipY = FLOOR_Y - 56 + bobY;
  const shoulderX = ANCHOR_X + leanX;
  const shoulderY = hipY - 52;
  const headX = shoulderX + leanX * 0.15;
  const headY = shoulderY - 22;

  const INK = [18, 22, 32];
  const ARMOR = [48, 59, 82];
  const ARMOR_HI = [92, 114, 148];
  const ARMOR_SH = [26, 32, 46];
  const HAORI = [182, 50, 62];
  const HAORI_HI = [228, 92, 98];
  const HAORI_SH = [110, 26, 36];
  const SCARF = [234, 226, 211];
  const SCARF_SH = [174, 162, 146];
  const BRONZE = [214, 156, 56];
  const BRONZE_HI = [248, 206, 108];
  const BRONZE_SH = [132, 86, 26];
  const STEEL_HI = [235, 248, 255];
  const STEEL = [132, 174, 206];
  const STEEL_GLOW = [72, 208, 255];

  // Back billowing scarf tail
  drawPolygon(base, [
    [shoulderX - 8, shoulderY + 2],
    [shoulderX - 38 - cloakSway * 0.9, shoulderY + 12 - scarfLift],
    [shoulderX - 62 - cloakSway * 1.35, shoulderY + 34 - scarfLift * 1.3],
    [shoulderX - 46 - cloakSway * 1.05, shoulderY + 42 - scarfLift * 0.8],
    [shoulderX - 24 - cloakSway * 0.45, shoulderY + 24],
    [shoulderX - 2, shoulderY + 14],
  ], SCARF, SCARF_SH, [252, 248, 240]);

  // Flowing back haori cape
  drawPolygon(base, [
    [shoulderX - 18, shoulderY + 4],
    [shoulderX + 12, shoulderY + 4],
    [hipX + 18 + cloakSway * 0.25, hipY + 34],
    [hipX - 18 - cloakSway * 0.5, hipY + 40],
    [hipX - 42 - cloakSway * 0.95, hipY + 26],
  ], HAORI, HAORI_SH, HAORI_HI);

  // Back leg & boot (left)
  const lKneeX = (hipX - 6 + ANCHOR_X + leftFoot[0]) * 0.5 + kneeBend;
  const lKneeY = (hipY + FLOOR_Y - 10 + leftFoot[1]) * 0.5 - 2;
  drawCapsule(base, hipX - 7, hipY + 4, lKneeX, lKneeY, 10, 8.5, ARMOR_SH, ARMOR, INK);
  drawCapsule(base, lKneeX, lKneeY, ANCHOR_X + leftFoot[0], FLOOR_Y - 10 + leftFoot[1], 8.5, 7, ARMOR_SH, ARMOR, INK);
  // Left grounded boot
  drawPolygon(base, [
    [ANCHOR_X + leftFoot[0] - 8, FLOOR_Y - 14 + leftFoot[1]],
    [ANCHOR_X + leftFoot[0] + 7, FLOOR_Y - 14 + leftFoot[1]],
    [ANCHOR_X + leftFoot[0] + 15, FLOOR_Y - 2 + leftFoot[1]],
    [ANCHOR_X + leftFoot[0] - 9, FLOOR_Y - 1 + leftFoot[1]],
  ], [46, 52, 68], [22, 26, 36], ARMOR_HI);

  // Front leg & boot (right)
  const rKneeX = (hipX + 8 + ANCHOR_X + rightFoot[0]) * 0.5 + kneeBend * 0.85;
  const rKneeY = (hipY + FLOOR_Y - 10 + rightFoot[1]) * 0.5 - 2;
  drawCapsule(base, hipX + 7, hipY + 4, rKneeX, rKneeY, 10.5, 9, ARMOR, ARMOR_HI, ARMOR_SH);
  drawCapsule(base, rKneeX, rKneeY, ANCHOR_X + rightFoot[0], FLOOR_Y - 10 + rightFoot[1], 9, 7.5, ARMOR, ARMOR_HI, ARMOR_SH);
  // Right grounded boot + shin guard trim
  drawPolygon(base, [
    [ANCHOR_X + rightFoot[0] - 9, FLOOR_Y - 14 + rightFoot[1]],
    [ANCHOR_X + rightFoot[0] + 8, FLOOR_Y - 14 + rightFoot[1]],
    [ANCHOR_X + rightFoot[0] + 17, FLOOR_Y - 2 + rightFoot[1]],
    [ANCHOR_X + rightFoot[0] - 9, FLOOR_Y - 1 + rightFoot[1]],
  ], ARMOR, [24, 28, 40], ARMOR_HI);
  drawCapsule(base, rKneeX + 2, rKneeY + 2, ANCHOR_X + rightFoot[0] + 2, FLOOR_Y - 16 + rightFoot[1], 2.5, 2, BRONZE, BRONZE_HI, BRONZE_SH);

  // Torso armor cuirass
  drawPolygon(base, [
    [shoulderX - 20, shoulderY - 2],
    [shoulderX + 22, shoulderY - 2],
    [hipX + 16, hipY + 8],
    [hipX - 16, hipY + 8],
  ], ARMOR_HI, ARMOR_SH, [120, 146, 184]);

  // Waist crimson sash + bronze buckle
  drawPolygon(base, [
    [hipX - 18, hipY - 4],
    [hipX + 18, hipY - 4],
    [hipX + 19, hipY + 10],
    [hipX - 19, hipY + 10],
  ], HAORI, HAORI_SH, HAORI_HI);
  drawCapsule(base, hipX - 4, hipY + 3, hipX + 6, hipY + 3, 5, 5, BRONZE, BRONZE_HI, BRONZE_SH);

  // Off-hand arm
  const ohX = shoulderX + offHandOffset[0];
  const ohY = shoulderY + 28 + offHandOffset[1];
  drawCapsule(base, shoulderX - 15, shoulderY + 4, ohX, ohY, 7.5, 6, ARMOR_SH, ARMOR, INK);

  // Front haori shoulder drape
  drawPolygon(base, [
    [shoulderX - 24, shoulderY - 4],
    [shoulderX + 24, shoulderY - 4],
    [shoulderX + 22, shoulderY + 20],
    [shoulderX + 4, shoulderY + 16],
    [shoulderX - 8, shoulderY + 22],
    [shoulderX - 24, shoulderY + 16],
  ], HAORI, HAORI_SH, HAORI_HI);

  // Scarf collar wrap
  drawCapsule(base, shoulderX - 14, shoulderY - 2, shoulderX + 15, shoulderY - 2, 8, 8, SCARF, [252, 248, 242], SCARF_SH);

  // Head & shadowed face with glowing amber-cyan visor eyes
  drawCapsule(base, headX, headY - 8, headX, headY + 10, 13, 12, [42, 46, 58], [72, 78, 96], INK);
  drawCapsule(base, headX + 3, headY + 2, headX + 10, headY + 2, 2.3, 2.1, [246, 232, 168], [255, 250, 224], [190, 146, 62], visorGlow);

  // Iconic conical steel-rimmed kasa hat
  drawPolygon(base, [
    [headX, headY - 30],
    [headX + 38, headY - 6],
    [headX + 20, headY - 1],
    [headX - 20, headY - 1],
    [headX - 38, headY - 6],
  ], [76, 88, 114], [30, 36, 50], [148, 174, 208]);
  // Hat crimson band & bronze rim accent
  drawCapsule(base, headX - 22, headY - 10, headX + 22, headY - 10, 2.5, 2.5, HAORI, HAORI_HI, HAORI_SH);
  drawCapsule(base, headX - 34, headY - 5, headX + 34, headY - 5, 1.8, 1.8, BRONZE, BRONZE_HI, BRONZE_SH);

  // Weapon hand & glowing katana
  const handX = shoulderX + swordHandOffset[0];
  const handY = shoulderY + 18 + swordHandOffset[1];
  drawCapsule(base, shoulderX + 14, shoulderY + 4, handX, handY, 8, 6.5, ARMOR, ARMOR_HI, ARMOR_SH);

  const cosA = Math.cos(swordAngle);
  const sinA = Math.sin(swordAngle);
  const nx = -sinA;
  const ny = cosA;

  // Hilt & tsuba guard
  const pommelX = handX - cosA * 18;
  const pommelY = handY - sinA * 18;
  const guardX = handX + cosA * 6;
  const guardY = handY + sinA * 6;
  drawCapsule(base, pommelX, pommelY, guardX, guardY, 3.2, 3.2, [58, 34, 42], [116, 60, 72], INK);
  drawCapsule(base, guardX - nx * 9, guardY - ny * 9, guardX + nx * 9, guardY + ny * 9, 2.8, 2.8, BRONZE, BRONZE_HI, BRONZE_SH);

  // Katana blade with luminous edge
  const tipX = guardX + cosA * swordReach;
  const tipY = guardY + sinA * swordReach;
  drawPolygon(base, [
    [guardX + nx * 3.8, guardY + ny * 3.8],
    [tipX + nx * 1.1, tipY + ny * 1.1],
    [tipX + cosA * 8, tipY + sinA * 8],
    [guardX - nx * 3.2, guardY - ny * 3.2],
  ], STEEL_HI, STEEL, [255, 255, 255]);
  // Cyan energy fuller streak along blade
  drawCapsule(fx, guardX + cosA * 8, guardY + sinA * 8, tipX, tipY, 2.2, 1.0, STEEL_GLOW, [235, 252, 255], STEEL_GLOW, 0.85);

  // Optional slash crescent VFX (kept inside cell bounds for zero border bleed)
  if (slashArc) {
    drawSlashArc(
      fx,
      slashArc.cx,
      slashArc.cy,
      slashArc.radius,
      slashArc.thickness,
      slashArc.start,
      slashArc.end,
      STEEL_HI,
      STEEL_GLOW,
      slashArc.alpha ?? 0.9,
    );
  }
  if (parryFlare) {
    drawStarFlare(fx, parryFlare.x, parryFlare.y, parryFlare.size, [255, 250, 224], [242, 188, 72], 0.95);
  }

  // Outline character body first, then composite luminous VFX cleanly on top
  const outlined = addInkOutline(base, INK, 2);
  for (let i = 0; i < outlined.data.length; i += 4) {
    const fa = fx.data[i + 3] / 255;
    if (fa <= 0) continue;
    const x = (i / 4) % CELL;
    const y = Math.floor((i / 4) / CELL);
    blendPixel(outlined, x, y, fx.data[i], fx.data[i + 1], fx.data[i + 2], fa);
  }
  return outlined;
}

/**
 * Draw Hero B — Polearm Lancer (teal-jade lamellar armor, gold crested helm, navy pennant, long halberd).
 * Torso stays anchored near `ANCHOR_X` (128) while the spear extends +115px on active thrust.
 */
function renderLancerFrame(pose) {
  const {
    bobY = 0,
    leanX = 0,
    leftFoot = [-16, 0],
    rightFoot = [16, 0],
    kneeBend = 3,
    cloakSway = 0,
    spearAngle = -0.18,
    spearForward = 88,
    spearBack = 42,
    handOffset = [14, 0],
    thrustFlare = null,
    guardFlare = null,
  } = pose;

  const base = createImage(CELL, CELL, [0, 0, 0, 0]);
  const fx = createImage(CELL, CELL, [0, 0, 0, 0]);

  const hipX = ANCHOR_X + leanX * 0.4;
  const hipY = FLOOR_Y - 58 + bobY;
  const shoulderX = ANCHOR_X + leanX;
  const shoulderY = hipY - 54;
  const headX = shoulderX + leanX * 0.12;
  const headY = shoulderY - 22;

  const INK = [14, 22, 26];
  const JADE = [34, 96, 102];
  const JADE_HI = [78, 156, 162];
  const JADE_SH = [18, 52, 58];
  const GOLD = [224, 168, 56];
  const GOLD_HI = [248, 214, 118];
  const GOLD_SH = [138, 92, 24];
  const VIOLET = [62, 54, 102];
  const VIOLET_SH = [34, 28, 60];
  const VIOLET_HI = [104, 92, 154];
  const TASSEL = [214, 52, 68];
  const TASSEL_HI = [248, 106, 118];
  const AMBER_GLOW = [255, 206, 92];

  // Pennant cloak
  drawPolygon(base, [
    [shoulderX - 18, shoulderY + 2],
    [shoulderX + 6, shoulderY + 4],
    [hipX - 12 - cloakSway * 0.6, hipY + 38],
    [hipX - 42 - cloakSway * 1.15, hipY + 30],
    [shoulderX - 38 - cloakSway * 0.8, shoulderY + 24],
  ], VIOLET, VIOLET_SH, VIOLET_HI);

  // Legs & boots
  const lKneeX = (hipX - 6 + ANCHOR_X + leftFoot[0]) * 0.5 + kneeBend;
  const lKneeY = (hipY + FLOOR_Y - 10 + leftFoot[1]) * 0.5 - 2;
  drawCapsule(base, hipX - 6, hipY + 4, lKneeX, lKneeY, 10, 8.5, JADE_SH, JADE, INK);
  drawCapsule(base, lKneeX, lKneeY, ANCHOR_X + leftFoot[0], FLOOR_Y - 10 + leftFoot[1], 8.5, 7, JADE_SH, JADE, INK);
  drawPolygon(base, [
    [ANCHOR_X + leftFoot[0] - 8, FLOOR_Y - 14 + leftFoot[1]],
    [ANCHOR_X + leftFoot[0] + 7, FLOOR_Y - 14 + leftFoot[1]],
    [ANCHOR_X + leftFoot[0] + 15, FLOOR_Y - 2 + leftFoot[1]],
    [ANCHOR_X + leftFoot[0] - 9, FLOOR_Y - 1 + leftFoot[1]],
  ], JADE_SH, INK, JADE_HI);

  const rKneeX = (hipX + 8 + ANCHOR_X + rightFoot[0]) * 0.5 + kneeBend * 0.8;
  const rKneeY = (hipY + FLOOR_Y - 10 + rightFoot[1]) * 0.5 - 2;
  drawCapsule(base, hipX + 7, hipY + 4, rKneeX, rKneeY, 10.5, 9, JADE, JADE_HI, JADE_SH);
  drawCapsule(base, rKneeX, rKneeY, ANCHOR_X + rightFoot[0], FLOOR_Y - 10 + rightFoot[1], 9, 7.5, JADE, JADE_HI, JADE_SH);
  drawPolygon(base, [
    [ANCHOR_X + rightFoot[0] - 9, FLOOR_Y - 14 + rightFoot[1]],
    [ANCHOR_X + rightFoot[0] + 8, FLOOR_Y - 14 + rightFoot[1]],
    [ANCHOR_X + rightFoot[0] + 16, FLOOR_Y - 2 + rightFoot[1]],
    [ANCHOR_X + rightFoot[0] - 9, FLOOR_Y - 1 + rightFoot[1]],
  ], JADE, JADE_SH, JADE_HI);

  // Lamellar torso & gold waist belt
  drawPolygon(base, [
    [shoulderX - 19, shoulderY - 3],
    [shoulderX + 21, shoulderY - 3],
    [hipX + 16, hipY + 10],
    [hipX - 16, hipY + 10],
  ], JADE_HI, JADE_SH, [130, 206, 210]);
  drawCapsule(base, hipX - 16, hipY + 2, hipX + 16, hipY + 2, 5.5, 5.5, GOLD, GOLD_HI, GOLD_SH);

  // Pauldrons
  drawCapsule(base, shoulderX - 18, shoulderY + 2, shoulderX - 10, shoulderY + 6, 10, 8, GOLD, GOLD_HI, GOLD_SH);
  drawCapsule(base, shoulderX + 12, shoulderY + 2, shoulderX + 20, shoulderY + 6, 10.5, 8.5, GOLD, GOLD_HI, GOLD_SH);

  // Tall plumed lancer helm
  drawPolygon(base, [
    [headX - 8, headY - 26],
    [headX - 30 - cloakSway * 0.5, headY - 34],
    [headX - 42 - cloakSway * 0.7, headY - 20],
    [headX - 18, headY - 14],
  ], TASSEL, [130, 24, 38], TASSEL_HI);
  drawCapsule(base, headX, headY - 10, headX, headY + 10, 14, 12.5, JADE, JADE_HI, JADE_SH);
  // Gold brow crest & glowing visor slit
  drawPolygon(base, [
    [headX, headY - 30],
    [headX + 8, headY - 12],
    [headX - 4, headY - 12],
  ], GOLD_HI, GOLD_SH, [255, 240, 180]);
  drawCapsule(base, headX + 2, headY + 1, headX + 11, headY + 1, 2.4, 2.0, AMBER_GLOW, [255, 248, 210], GOLD);

  // Spear hands & shaft
  const cosA = Math.cos(spearAngle);
  const sinA = Math.sin(spearAngle);
  const nx = -sinA;
  const ny = cosA;
  const handX = shoulderX + handOffset[0];
  const handY = shoulderY + 22 + handOffset[1];
  const tailX = handX - cosA * spearBack;
  const tailY = handY - sinA * spearBack;
  const neckX = handX + cosA * spearForward;
  const neckY = handY + sinA * spearForward;
  const tipX = Math.min(CELL - 10, neckX + cosA * 30);
  const tipY = clamp(neckY + sinA * 30, 10, CELL - 10);

  // Back arm
  drawCapsule(base, shoulderX - 14, shoulderY + 6, handX - cosA * 18, handY - sinA * 18, 7, 5.5, JADE_SH, JADE, INK);
  // Spear shaft (dark lacquered ash wood)
  drawCapsule(base, tailX, tailY, neckX, neckY, 3.2, 3.2, [96, 68, 48], [148, 108, 76], [42, 28, 20]);
  // Crimson tassel beneath spear head
  drawPolygon(base, [
    [neckX, neckY],
    [neckX - cosA * 12 + nx * 9, neckY - sinA * 12 + ny * 9 + 6],
    [neckX - cosA * 18, neckY - sinA * 18 + 14],
    [neckX - cosA * 10 - nx * 4, neckY - sinA * 10 - ny * 4 + 7],
  ], TASSEL, [120, 22, 34], TASSEL_HI);
  // Halberd spear blade
  drawPolygon(base, [
    [neckX + nx * 7, neckY + ny * 7],
    [tipX, tipY],
    [neckX - nx * 7, neckY - ny * 7],
    [neckX - cosA * 6, neckY - sinA * 6],
  ], [244, 248, 255], [146, 178, 198], [255, 255, 255]);
  // Front arm
  drawCapsule(base, shoulderX + 14, shoulderY + 6, handX, handY, 7.5, 6, JADE, JADE_HI, JADE_SH);
  // Luminous tip line
  drawCapsule(fx, neckX, neckY, tipX, tipY, 2.2, 1.0, AMBER_GLOW, [255, 252, 228], AMBER_GLOW, 0.85);

  if (thrustFlare) {
    drawStarFlare(fx, thrustFlare.x, thrustFlare.y, thrustFlare.size, [255, 252, 230], AMBER_GLOW, 0.92);
  }
  if (guardFlare) {
    drawStarFlare(fx, guardFlare.x, guardFlare.y, guardFlare.size, [240, 252, 255], [96, 218, 255], 0.92);
  }

  const outlined = addInkOutline(base, INK, 2);
  for (let i = 0; i < outlined.data.length; i += 4) {
    const fa = fx.data[i + 3] / 255;
    if (fa <= 0) continue;
    const x = (i / 4) % CELL;
    const y = Math.floor((i / 4) / CELL);
    blendPixel(outlined, x, y, fx.data[i], fx.data[i + 1], fx.data[i + 2], fa);
  }
  return outlined;
}

/**
 * Generate a clean studio portrait on flat `#8FA69A` sage-green backdrop with a bright
 * white/ivory billowing scarf to verify `asset prep --matte flood --key-color '#8FA69A'`.
 */
function renderSageGreenScarfCutout() {
  const w = 256;
  const h = 256;
  const bg = createImage(w, h, [0x8f, 0xa6, 0x9a, 255]);
  const fg = createImage(w, h, [0, 0, 0, 0]);

  const INK = [18, 22, 32];
  const ARMOR = [46, 56, 78];
  const ARMOR_HI = [94, 114, 146];
  const ARMOR_SH = [26, 30, 44];
  const HAORI = [182, 50, 62];
  const HAORI_SH = [108, 26, 36];
  const HAORI_HI = [226, 94, 102];
  const SCARF_WHITE = [248, 246, 242];
  const SCARF_SH = [208, 206, 202];

  // Shoulders & haori
  drawPolygon(fg, [
    [68, 236],
    [78, 168],
    [128, 152],
    [178, 168],
    [188, 236],
  ], ARMOR, ARMOR_SH, ARMOR_HI);
  drawPolygon(fg, [
    [74, 236],
    [82, 168],
    [108, 160],
    [104, 236],
  ], HAORI, HAORI_SH, HAORI_HI);
  drawPolygon(fg, [
    [182, 236],
    [174, 168],
    [148, 160],
    [152, 236],
  ], HAORI, HAORI_SH, HAORI_HI);

  // Billowing bright white scarf (specifically tests flood-matte preserves white interior!)
  drawPolygon(fg, [
    [84, 142],
    [172, 142],
    [198, 174],
    [224, 198],
    [196, 212],
    [164, 184],
    [128, 192],
    [88, 178],
  ], SCARF_WHITE, SCARF_SH, [255, 255, 255]);

  // Head & steel kasa hat
  drawCapsule(fg, 128, 102, 128, 134, 28, 25, [42, 46, 58], [76, 82, 100], INK);
  drawCapsule(fg, 114, 116, 124, 116, 4, 3.6, [250, 232, 164], [255, 250, 224], [190, 146, 62]);
  drawCapsule(fg, 132, 116, 142, 116, 4, 3.6, [250, 232, 164], [255, 250, 224], [190, 146, 62]);
  drawPolygon(fg, [
    [128, 36],
    [206, 94],
    [170, 104],
    [86, 104],
    [50, 94],
  ], [78, 90, 116], [30, 36, 50], [150, 176, 210]);
  drawCapsule(fg, 76, 84, 180, 84, 5, 5, HAORI, HAORI_HI, HAORI_SH);

  const outlined = addInkOutline(fg, INK, 3);
  for (let i = 0; i < outlined.data.length; i += 4) {
    const a = outlined.data[i + 3] / 255;
    if (a <= 0) continue;
    const x = (i / 4) % w;
    const y = Math.floor((i / 4) / w);
    blendPixel(bg, x, y, outlined.data[i], outlined.data[i + 1], outlined.data[i + 2], a);
  }
  return bg;
}

function writeFrame(dir, name, image) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), encodePng(image));
}

export function generateDemoSprites({ outDir, secondCharacter = false } = {}) {
  const startMs = Date.now();
  const resolvedOut = path.resolve(outDir);
  const heroDir = path.join(resolvedOut, 'hero');
  fs.mkdirSync(heroDir, { recursive: true });

  // Hero A — idle (4f)
  const heroIdlePoses = [
    { bobY: 0, cloakSway: 0, scarfLift: 0, swordAngle: -0.35, swordReach: 58, swordHandOffset: [16, 4] },
    { bobY: -3, cloakSway: 6, scarfLift: 4, swordAngle: -0.32, swordReach: 58, swordHandOffset: [16, 2] },
    { bobY: -4, cloakSway: 10, scarfLift: 7, swordAngle: -0.29, swordReach: 58, swordHandOffset: [15, 0] },
    { bobY: -2, cloakSway: 5, scarfLift: 3, swordAngle: -0.33, swordReach: 58, swordHandOffset: [16, 3] },
  ];
  heroIdlePoses.forEach((p, idx) => writeFrame(path.join(heroDir, 'idle'), `f_${String(idx).padStart(2, '0')}.png`, renderRoninFrame(p)));

  // Hero A — run (6f)
  const heroRunPoses = [
    { bobY: -6, leanX: 12, leftFoot: [-28, -4], rightFoot: [26, 0], kneeBend: 6, cloakSway: 18, scarfLift: 12, swordAngle: 2.55, swordReach: 58, swordHandOffset: [-2, 6] },
    { bobY: -2, leanX: 13, leftFoot: [-16, -2], rightFoot: [16, 0], kneeBend: 8, cloakSway: 24, scarfLift: 16, swordAngle: 2.62, swordReach: 58, swordHandOffset: [-4, 5] },
    { bobY: -7, leanX: 14, leftFoot: [12, 0], rightFoot: [-18, -6], kneeBend: 5, cloakSway: 28, scarfLift: 19, swordAngle: 2.58, swordReach: 58, swordHandOffset: [-3, 3] },
    { bobY: -5, leanX: 12, leftFoot: [26, 0], rightFoot: [-28, -5], kneeBend: 6, cloakSway: 22, scarfLift: 15, swordAngle: 2.52, swordReach: 58, swordHandOffset: [-2, 6] },
    { bobY: -1, leanX: 13, leftFoot: [14, 0], rightFoot: [-14, -2], kneeBend: 8, cloakSway: 20, scarfLift: 13, swordAngle: 2.60, swordReach: 58, swordHandOffset: [-4, 4] },
    { bobY: -6, leanX: 14, leftFoot: [-14, -6], rightFoot: [12, 0], kneeBend: 5, cloakSway: 25, scarfLift: 17, swordAngle: 2.56, swordReach: 58, swordHandOffset: [-3, 4] },
  ];
  heroRunPoses.forEach((p, idx) => writeFrame(path.join(heroDir, 'run'), `f_${String(idx).padStart(2, '0')}.png`, renderRoninFrame(p)));

  // Hero A — slash (4 asymmetric keys: torso centered on x=128, blade sweeps +105px right!)
  const heroSlashPoses = [
    // 0: Windup — blade coiled overhead-left, tight torso stays centered
    { bobY: 3, leanX: -8, leftFoot: [-16, 0], rightFoot: [16, 0], kneeBend: 5, cloakSway: -6, scarfLift: 2, swordAngle: -2.25, swordReach: 64, swordHandOffset: [-6, -24], offHandOffset: [4, -10] },
    // 1: Release — blade whips overhead forward
    { bobY: -2, leanX: 4, leftFoot: [-18, 0], rightFoot: [18, 0], kneeBend: 6, cloakSway: 14, scarfLift: 10, swordAngle: -0.78, swordReach: 86, swordHandOffset: [18, -14], offHandOffset: [-14, 0], slashArc: { cx: 128, cy: 142, radius: 74, thickness: 14, start: -2.05, end: -0.75, alpha: 0.72 } },
    // 2: Active full extension — blade + crescent arc reach +106px right while boots stay planted!
    { bobY: 4, leanX: 6, leftFoot: [-18, 0], rightFoot: [18, 0], kneeBend: 8, cloakSway: 24, scarfLift: 14, swordAngle: -0.02, swordReach: 102, swordHandOffset: [22, 0], offHandOffset: [-18, 4], slashArc: { cx: 122, cy: 142, radius: 104, thickness: 22, start: -1.18, end: 0.32, alpha: 0.96 } },
    // 3: Follow-through / recovery — blade settles low right
    { bobY: 2, leanX: 2, leftFoot: [-17, 0], rightFoot: [17, 0], kneeBend: 6, cloakSway: 14, scarfLift: 8, swordAngle: 0.42, swordReach: 74, swordHandOffset: [16, 12], offHandOffset: [-14, 4], slashArc: { cx: 126, cy: 146, radius: 82, thickness: 12, start: -0.35, end: 0.65, alpha: 0.48 } },
  ];
  heroSlashPoses.forEach((p, idx) => writeFrame(path.join(heroDir, 'slash'), `f_${String(idx).padStart(2, '0')}.png`, renderRoninFrame(p)));

  // Hero A — parry (2f)
  const heroParryPoses = [
    { bobY: 2, leanX: -4, leftFoot: [-18, 0], rightFoot: [16, 0], kneeBend: 7, cloakSway: 10, scarfLift: 6, swordAngle: -1.42, swordReach: 68, swordHandOffset: [18, 8], offHandOffset: [6, 0], parryFlare: { x: 152, y: 122, size: 30 } },
    { bobY: 1, leanX: -2, leftFoot: [-17, 0], rightFoot: [16, 0], kneeBend: 6, cloakSway: 6, scarfLift: 3, swordAngle: -1.35, swordReach: 66, swordHandOffset: [17, 7], offHandOffset: [4, 2], parryFlare: { x: 154, y: 124, size: 18 } },
  ];
  heroParryPoses.forEach((p, idx) => writeFrame(path.join(heroDir, 'parry'), `f_${String(idx).padStart(2, '0')}.png`, renderRoninFrame(p)));

  // Hero A — #8FA69A sage-green white-scarf cutout for matte de-halo audit
  const scarfPath = path.join(resolvedOut, 'scarf-cutout-sage.png');
  fs.writeFileSync(scarfPath, encodePng(renderSageGreenScarfCutout()));

  const result = {
    ok: true,
    cellSize: [CELL, CELL],
    characters: ['hero'],
    scarfCutout: 'scarf-cutout-sage.png',
    frameCounts: { hero: { idle: 4, run: 6, slash: 4, parry: 2 } },
  };

  if (secondCharacter) {
    const lancerDir = path.join(resolvedOut, 'lancer');
    fs.mkdirSync(lancerDir, { recursive: true });

    const lancerIdle = [
      { bobY: 0, cloakSway: 0, spearAngle: -0.28, spearForward: 72, spearBack: 44 },
      { bobY: -3, cloakSway: 5, spearAngle: -0.26, spearForward: 72, spearBack: 44 },
      { bobY: -4, cloakSway: 9, spearAngle: -0.24, spearForward: 72, spearBack: 44 },
      { bobY: -1, cloakSway: 4, spearAngle: -0.27, spearForward: 72, spearBack: 44 },
    ];
    lancerIdle.forEach((p, idx) => writeFrame(path.join(lancerDir, 'idle'), `f_${String(idx).padStart(2, '0')}.png`, renderLancerFrame(p)));

    const lancerRun = [
      { bobY: -5, leanX: 11, leftFoot: [-26, -3], rightFoot: [24, 0], cloakSway: 18, spearAngle: -0.14, spearForward: 78, spearBack: 42 },
      { bobY: -1, leanX: 12, leftFoot: [-14, -2], rightFoot: [14, 0], cloakSway: 24, spearAngle: -0.12, spearForward: 78, spearBack: 42 },
      { bobY: -6, leanX: 13, leftFoot: [10, 0], rightFoot: [-16, -5], cloakSway: 27, spearAngle: -0.15, spearForward: 78, spearBack: 42 },
      { bobY: -4, leanX: 11, leftFoot: [24, 0], rightFoot: [-26, -4], cloakSway: 20, spearAngle: -0.13, spearForward: 78, spearBack: 42 },
      { bobY: -1, leanX: 12, leftFoot: [12, 0], rightFoot: [-12, -2], cloakSway: 22, spearAngle: -0.12, spearForward: 78, spearBack: 42 },
      { bobY: -5, leanX: 13, leftFoot: [-12, -5], rightFoot: [10, 0], cloakSway: 25, spearAngle: -0.14, spearForward: 78, spearBack: 42 },
    ];
    lancerRun.forEach((p, idx) => writeFrame(path.join(lancerDir, 'run'), `f_${String(idx).padStart(2, '0')}.png`, renderLancerFrame(p)));

    // Hero B — thrust (4 asymmetric keys: spear extends +115px right while boots stay grounded!)
    const lancerThrust = [
      { bobY: 3, leanX: -7, leftFoot: [-17, 0], rightFoot: [16, 0], cloakSway: -4, spearAngle: -0.06, spearForward: 48, spearBack: 64, handOffset: [-4, 2] },
      { bobY: 1, leanX: 3, leftFoot: [-18, 0], rightFoot: [18, 0], cloakSway: 12, spearAngle: -0.03, spearForward: 80, spearBack: 44, handOffset: [16, 0] },
      { bobY: 3, leanX: 6, leftFoot: [-18, 0], rightFoot: [18, 0], cloakSway: 22, spearAngle: 0.0, spearForward: 94, spearBack: 24, handOffset: [16, -1], thrustFlare: { x: 228, y: 141, size: 20 } },
      { bobY: 2, leanX: 2, leftFoot: [-17, 0], rightFoot: [17, 0], cloakSway: 10, spearAngle: -0.08, spearForward: 68, spearBack: 44, handOffset: [12, 3] },
    ];
    lancerThrust.forEach((p, idx) => writeFrame(path.join(lancerDir, 'thrust'), `f_${String(idx).padStart(2, '0')}.png`, renderLancerFrame(p)));

    const lancerGuard = [
      { bobY: 2, leanX: -4, leftFoot: [-18, 0], rightFoot: [16, 0], cloakSway: 8, spearAngle: -0.92, spearForward: 66, spearBack: 38, handOffset: [14, 4], guardFlare: { x: 170, y: 104, size: 24 } },
      { bobY: 1, leanX: -2, leftFoot: [-17, 0], rightFoot: [16, 0], cloakSway: 5, spearAngle: -0.88, spearForward: 64, spearBack: 38, handOffset: [13, 4], guardFlare: { x: 168, y: 106, size: 14 } },
    ];
    lancerGuard.forEach((p, idx) => writeFrame(path.join(lancerDir, 'guard'), `f_${String(idx).padStart(2, '0')}.png`, renderLancerFrame(p)));

    result.characters.push('lancer');
    result.frameCounts.lancer = { idle: 4, run: 6, thrust: 4, guard: 2 };
  }

  result.spriteGenMs = Date.now() - startMs;
  return result;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  let outDir = '';
  let secondCharacter = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--out' && args[i + 1]) {
      outDir = args[i + 1];
      i += 1;
    } else if (args[i] === '--second-character') {
      secondCharacter = true;
    }
  }
  if (!outDir) {
    console.error('Usage: node generate-demo-sprites.mjs --out <dir> [--second-character]');
    process.exit(2);
  }
  const summary = generateDemoSprites({ outDir, secondCharacter });
  console.log(JSON.stringify(summary, null, 2));
}
