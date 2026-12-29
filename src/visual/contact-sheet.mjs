import fs from 'node:fs';
import path from 'node:path';
import {
  ensureDir,
  escapeMarkup,
  Pilot2DError,
  resolveContainedPath,
  spawnFileCapture,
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
import { composeAllFilmstrips } from './filmstrip.mjs';

const CSP_HEADER =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline';";

function formatShortPct(val) {
  return typeof val === 'number' ? `${val.toFixed(1)}%` : 'n/a';
}

/**
 * Compose HUD-overlaid Contact Sheet (`contact-sheet.svg`, `contact-sheet.png`),
 * CSP-locked `report.html`, and optional `replay.mp4` (`ffmpeg libx264`).
 */
export function composeReport({
  telemetry,
  framesDir,
  outDir,
  gateResult = null,
  replay = null,
  video = false,
}) {
  ensureDir(outDir);
  const checkpoints = telemetry.checkpoints ?? [];
  if (checkpoints.length === 0) {
    throw new Pilot2DError('Telemetry contains no checkpoints to compose', 2, 'NO_CHECKPOINTS');
  }

  const evalByCp = new Map();
  if (gateResult?.checkpoints) {
    for (const entry of gateResult.checkpoints) {
      evalByCp.set(entry.id, entry);
    }
  }
  const replayByCp = new Map();
  if (replay?.checkpoints) {
    for (const entry of replay.checkpoints) {
      replayByCp.set(entry.id, entry);
    }
  }

  // Load frames safely via path containment guard
  const loadedFrames = checkpoints.map((cp) => {
    const absFrame = resolveContainedPath(framesDir, cp.frameFile, { mustExist: true });
    const img = decodePng(fs.readFileSync(absFrame));
    const evalInfo = evalByCp.get(cp.id) ?? null;
    const replayInfo = replayByCp.get(cp.id) ?? null;
    const rois = cp.rois ?? replayInfo?.roiCheck ?? [];
    return { cp, absFrame, img, evalInfo, rois };
  });

  const overallOk = gateResult ? Boolean(gateResult.ok) : true;
  const isSoftwareRenderer = telemetry.remote?.softwareRenderer === true;
  const advisories = Array.isArray(gateResult?.advisories) ? gateResult.advisories : [];
  const hasSwNotice = isSoftwareRenderer || advisories.length > 0;
  const cols = loadedFrames.length <= 2 ? loadedFrames.length : loadedFrames.length <= 4 ? 2 : 3;
  const rows = Math.ceil(loadedFrames.length / cols);

  const cellW = 480;
  const cellImgH = 270;
  const cellHudH = 54;
  const gap = 16;
  const headerH = 72;
  const canvasW = gap + cols * (cellW + gap);
  const canvasH = headerH + gap + rows * (cellImgH + cellHudH + gap);

  // 1. Raster contact-sheet.png (pure Node)
  const sheet = createImage(canvasW, canvasH, [18, 20, 26, 255]);
  fillRect(sheet, 0, 0, canvasW, headerH, [11, 13, 18, 255]);
  const badgeColor = overallOk ? [46, 160, 67, 255] : [218, 54, 51, 255];
  fillRect(sheet, gap, 18, 128, 36, badgeColor);
  drawText(sheet, overallOk ? 'PASS' : 'FAIL', gap + 36, 29, [255, 255, 255, 255], 2);

  const titleLine = `PILOT2D ${telemetry.runner} ${telemetry.resolution[0]}X${telemetry.resolution[1]} SEED=${telemetry.seed}`;
  drawText(sheet, titleLine.slice(0, hasSwNotice ? 50 : 62), gap + 148, 20, [236, 238, 244, 255], 2);
  const swSuffix = hasSwNotice
    ? ` | SW-XVFB${advisories.length > 0 ? ` (${advisories.length} ADV)` : ''}`
    : '';
  const metaLine = `FPS ${telemetry.avgFps} (1% ${telemetry.onePercentLowFps}) | DRAW ${telemetry.maxDrawCalls} | ERR ${telemetry.runtimeErrors} | START ${telemetry.startupMs}MS${swSuffix}`;
  drawText(sheet, metaLine.slice(0, 88), gap + 148, 44, [168, 176, 192, 255], 1);
  if (hasSwNotice && canvasW >= 620) {
    const swBadgeW = 108;
    const swBadgeX = canvasW - gap - swBadgeW;
    fillRect(sheet, swBadgeX, 20, swBadgeW, 30, [154, 103, 0, 255]);
    strokeRect(sheet, swBadgeX, 20, swBadgeW, 30, [210, 153, 34, 255], 1);
    drawText(sheet, 'SW-XVFB', swBadgeX + 12, 28, [255, 248, 220, 255], 2);
  }

  const svgCards = [];
  const htmlCards = [];

  loadedFrames.forEach((entry, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x = gap + col * (cellW + gap);
    const y = headerH + gap + row * (cellImgH + cellHudH + gap);
    const cpOk = entry.evalInfo ? Boolean(entry.evalInfo.ok) : entry.cp.errors === 0;
    const borderCol = cpOk ? [64, 150, 84, 255] : [218, 54, 51, 255];

    fillRect(sheet, x, y, cellW, cellImgH + cellHudH, [26, 29, 38, 255]);
    const thumb = resizeBilinear(entry.img, cellW, cellImgH);
    blitImage(sheet, thumb, x, y);

    // Draw ROI overlay boxes on raster sheet
    const svgRois = [];
    for (const roi of entry.rois) {
      const [rx, ry, rw, rh] = roi.rectNorm;
      const bx = x + Math.round(rx * cellW);
      const by = y + Math.round(ry * cellImgH);
      const bw = Math.max(4, Math.round(rw * cellW));
      const bh = Math.max(4, Math.round(rh * cellImgH));
      const roiEval = entry.evalInfo?.analysis?.rois?.find((r) => r.id === roi.id);
      const roiCol = roiEval && !roiEval.ok ? [255, 80, 80, 255] : [242, 180, 65, 255];
      strokeRect(sheet, bx, by, bw, bh, roiCol, 2);
      const labelText = roi.id.slice(0, 20);
      const labelW = labelText.length * 6 + 8;
      fillRect(sheet, bx, Math.max(y, by - 12), Math.min(x + cellW - bx, labelW), 12, [10, 12, 16, 225]);
      drawText(sheet, labelText, bx + 3, Math.max(y + 2, by - 10), roiCol, 1);

      const strokeHex = roiEval && !roiEval.ok ? '#ff5050' : '#f2b441';
      svgRois.push(
        `<rect x="${(rx * cellW).toFixed(1)}" y="${(ry * cellImgH).toFixed(1)}" width="${(rw * cellW).toFixed(1)}" height="${(rh * cellImgH).toFixed(1)}" fill="none" stroke="${strokeHex}" stroke-width="2" stroke-dasharray="5,3"/>` +
        `<text x="${(rx * cellW + 4).toFixed(1)}" y="${Math.max(12, ry * cellImgH - 4).toFixed(1)}" fill="${strokeHex}" font-family="monospace" font-size="11">${escapeMarkup(roi.id)}</text>`,
      );
    }

    strokeRect(sheet, x, y, cellW, cellImgH + cellHudH, borderCol, 2);
    const statusLabel = cpOk ? 'PASS' : 'FAIL';
    const pal = entry.evalInfo?.analysis?.palette;
    const palText = pal
      ? `PAL ${(pal.compliantPixelRatio * 100).toFixed(1)}% CHR ${formatShortPct(pal.unauthorizedChromaPct)}`
      : `FPS ${entry.cp.avgFps} DRAW ${entry.cp.drawCalls}`;
    const diffVal = entry.evalInfo?.frameDiffRatio;
    const diffText = typeof diffVal === 'number' ? ` DIFF ${(diffVal * 100).toFixed(1)}%` : '';
    const line1 = `${statusLabel} ${entry.cp.id}`;
    const line2 = `${palText}${diffText} ERR:${entry.cp.errors}`;

    drawText(sheet, line1.slice(0, 38), x + 10, y + cellImgH + 10, cpOk ? [126, 231, 135, 255] : [255, 123, 114, 255], 2);
    drawText(sheet, line2.slice(0, 74), x + 10, y + cellImgH + 34, [200, 206, 218, 255], 1);

    const thumbPngBase64 = encodePng(thumb).toString('base64');
    const dataUri = `data:image/png;base64,${thumbPngBase64}`;
    const borderHex = cpOk ? '#409654' : '#da3633';
    const statusHex = cpOk ? '#7ee787' : '#ff7b72';

    svgCards.push(
      `<g transform="translate(${x}, ${y})">` +
        `<rect width="${cellW}" height="${cellImgH + cellHudH}" fill="#1a1d26" stroke="${borderHex}" stroke-width="2" rx="4"/>` +
        `<image href="${dataUri}" x="0" y="0" width="${cellW}" height="${cellImgH}" preserveAspectRatio="none"/>` +
        svgRois.join('') +
        `<text x="10" y="${cellImgH + 22}" fill="${statusHex}" font-family="monospace" font-size="14" font-weight="bold">${escapeMarkup(statusLabel)} ${escapeMarkup(entry.cp.id)}</text>` +
        `<text x="10" y="${cellImgH + 42}" fill="#c8ceda" font-family="monospace" font-size="11">${escapeMarkup(line2)}</text>` +
      `</g>`,
    );

    const failureItems = (entry.evalInfo?.failures ?? [])
      .map((f) => `<li>${escapeMarkup(f)}</li>`)
      .join('');
    const roiDetails = (entry.evalInfo?.analysis?.rois ?? [])
      .map(
        (r) =>
          `<span class="chip ${r.ok ? 'ok' : 'fail'}">${escapeMarkup(r.id)}: ${r.effectiveContrast.toFixed(2)}:1 (int ${r.internalContrast.toFixed(2)}, fg ${r.figureGroundContrast.toFixed(2)})</span>`,
      )
      .join(' ');
    const accentDetails = (pal?.accents ?? [])
      .map(
        (a) =>
          `<span class="chip ${a.ok ? 'ok' : 'fail'}">${escapeMarkup(a.id)}: ${a.coveragePct.toFixed(2)}%</span>`,
      )
      .join(' ');

    htmlCards.push(
      `<article class="card ${cpOk ? 'pass' : 'fail'}">` +
        `<div class="thumb-wrap"><img src="${dataUri}" alt="${escapeMarkup(entry.cp.id)}"/></div>` +
        `<div class="meta">` +
          `<h3><span class="pill ${cpOk ? 'ok' : 'fail'}">${escapeMarkup(statusLabel)}</span> ${escapeMarkup(entry.cp.id)}</h3>` +
          `<p class="stats">FPS ${escapeMarkup(entry.cp.avgFps)} · Draw calls ${escapeMarkup(entry.cp.drawCalls)} · Errors ${escapeMarkup(entry.cp.errors)}${typeof diffVal === 'number' ? ` · Diff ${(diffVal * 100).toFixed(1)}%` : ''}</p>` +
          (pal
            ? `<p class="stats">Palette ${(pal.compliantPixelRatio * 100).toFixed(2)}% · Unauth chroma ${pal.unauthorizedChromaPct.toFixed(2)}% · Avg ΔE ${pal.avgDeltaE.toFixed(2)}</p>`
            : '') +
          (accentDetails ? `<div class="chips">${accentDetails}</div>` : '') +
          (roiDetails ? `<div class="chips">${roiDetails}</div>` : '') +
          (failureItems ? `<ul class="failures">${failureItems}</ul>` : '') +
        `</div>` +
      `</article>`,
    );
  });

  // Pre-validate all output targets inside outDir (blocks dangling or escaping symlinks)
  const sheetPngPath = resolveContainedPath(outDir, 'contact-sheet.png', {
    mustExist: false,
    rejectSymlinkLeaf: true,
  });
  const sheetSvgPath = resolveContainedPath(outDir, 'contact-sheet.svg', {
    mustExist: false,
    rejectSymlinkLeaf: true,
  });
  const reportHtmlPath = resolveContainedPath(outDir, 'report.html', {
    mustExist: false,
    rejectSymlinkLeaf: true,
  });
  const mp4TargetPath = video
    ? resolveContainedPath(outDir, 'replay.mp4', { mustExist: false, rejectSymlinkLeaf: true })
    : null;

  const sheetPngBuf = encodePng(sheet);
  writeFileContained(outDir, 'contact-sheet.png', sheetPngBuf);

  // 2. Vector contact-sheet.svg
  const svgContent = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasW}" height="${canvasH}" viewBox="0 0 ${canvasW} ${canvasH}">`,
    `<rect width="${canvasW}" height="${canvasH}" fill="#12141a"/>`,
    `<rect width="${canvasW}" height="${headerH}" fill="#0b0d12"/>`,
    `<rect x="${gap}" y="18" width="120" height="36" rx="4" fill="${overallOk ? '#2ea043' : '#da3633'}"/>`,
    `<text x="${gap + 60}" y="42" text-anchor="middle" fill="#ffffff" font-family="monospace" font-size="18" font-weight="bold">${overallOk ? 'PASS' : 'FAIL'}</text>`,
    `<text x="${gap + 140}" y="34" fill="#eceef4" font-family="monospace" font-size="18" font-weight="bold">${escapeMarkup(titleLine)}</text>`,
    `<text x="${gap + 140}" y="54" fill="#a8b0c0" font-family="monospace" font-size="12">${escapeMarkup(metaLine)}</text>`,
    ...(hasSwNotice && canvasW >= 620
      ? [
          `<rect x="${canvasW - gap - 108}" y="20" width="108" height="30" rx="4" fill="#9a6700" stroke="#d29922" stroke-width="1"/>`,
          `<text x="${canvasW - gap - 54}" y="40" text-anchor="middle" fill="#fff8dc" font-family="monospace" font-size="14" font-weight="bold">SW-XVFB</text>`,
        ]
      : []),
    ...svgCards,
    `</svg>`,
    '',
  ].join('\n');
  writeFileContained(outDir, 'contact-sheet.svg', svgContent, 'utf8');

  // 2b. Optional high-density Action Filmstrips
  const filmstripResults = composeAllFilmstrips({
    telemetry,
    framesDir,
    outDir,
    replay,
  });
  const filmstripSectionHtml = filmstripResults.length > 0
    ? `<section style="margin-bottom:24px;">` +
      `<h2 style="font-size:14px;color:#9aa3b8;text-transform:uppercase;">Action Filmstrip</h2>` +
      filmstripResults
        .map((fsItem) => {
          const uri = `data:image/png;base64,${fsItem.pngBuffer.toString('base64')}`;
          return (
            `<div style="margin-bottom:16px;">` +
            `<p class="stats" style="margin-bottom:6px;"><strong>${escapeMarkup(fsItem.id)}</strong> · ${escapeMarkup(fsItem.frameCount)} frame(s) · ${escapeMarkup(fsItem.output)}</p>` +
            `<img class="sheet" src="${uri}" alt="action filmstrip ${escapeMarkup(fsItem.id)}"/>` +
            `</div>`
          );
        })
        .join('\n  ') +
      `</section>`
    : '';

  // 3. CSP-locked report.html (zero scripts, zero external URLs)
  const runtimeFailures = (gateResult?.failures ?? [])
    .map((f) => `<li>${escapeMarkup(f)}</li>`)
    .join('');
  const advisoryItems = advisories
    .map((a) => `<li>${escapeMarkup(typeof a === 'string' ? a : (a?.message ?? `${a?.metric ?? 'timing'}: ${a?.observed ?? ''}`))}</li>`)
    .join('');
  const swBannerHtml = hasSwNotice
    ? `<section class="advisory"><strong>SW-XVFB Software Renderer Notice</strong>${
        telemetry.remote?.gpuName
          ? ` — Renderer: <span>${escapeMarkup(telemetry.remote.gpuName)}</span>`
          : ''
      }${
        advisoryItems
          ? `<ul>${advisoryItems}</ul>`
          : `<p style="margin:6px 0 0 0;font-size:12px;">Measured timing metrics reflect software rendering inside Xvfb. Visual, palette, ROI, diff, draw-call, and runtime-error gates remain strictly blocking.</p>`
      }</section>`
    : '';
  const sheetDataUri = `data:image/png;base64,${sheetPngBuf.toString('base64')}`;
  const htmlContent = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP_HEADER}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>pilot2d Verification Report</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #0e1015; color: #e6e9ef; padding: 24px; }
  header { display: flex; flex-wrap: wrap; align-items: center; gap: 16px; border-bottom: 1px solid #2a2f3a; padding-bottom: 16px; margin-bottom: 20px; }
  .badge { padding: 6px 14px; border-radius: 4px; font-weight: 700; font-size: 16px; color: #fff; background: ${overallOk ? '#2ea043' : '#da3633'}; }
  .badge.sw { background: #9a6700; border: 1px solid #d29922; color: #fff8dc; font-size: 13px; }
  .advisory { background: #3b2d0a; border: 1px solid #d29922; padding: 12px 16px; border-radius: 6px; margin-bottom: 20px; color: #f6e3a1; font-size: 12px; }
  .advisory ul { margin: 6px 0 0 0; padding-left: 18px; }
  .summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; margin-bottom: 20px; }
  .metric { background: #161922; border: 1px solid #262b36; border-radius: 6px; padding: 10px 12px; }
  .metric .label { font-size: 11px; color: #8b94a8; text-transform: uppercase; }
  .metric .val { font-size: 18px; font-weight: 600; margin-top: 2px; }
  .sheet { max-width: 100%; height: auto; border: 1px solid #262b36; border-radius: 6px; margin-bottom: 24px; display: block; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; }
  .card { background: #161922; border: 1px solid #262b36; border-radius: 6px; overflow: hidden; }
  .card.fail { border-color: #da3633; }
  .card.pass { border-color: #2f5e39; }
  .thumb-wrap img { width: 100%; height: auto; display: block; }
  .meta { padding: 12px; }
  .meta h3 { margin: 0 0 8px 0; font-size: 14px; display: flex; align-items: center; gap: 8px; }
  .pill { font-size: 11px; padding: 2px 6px; border-radius: 3px; color: #fff; }
  .pill.ok { background: #2ea043; }
  .pill.fail { background: #da3633; }
  .stats { margin: 4px 0; font-size: 12px; color: #b4bcd0; }
  .chips { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 6px; }
  .chip { font-size: 11px; padding: 2px 6px; border-radius: 3px; background: #222733; color: #d5dbe8; }
  .chip.fail { background: #4a1e20; color: #ff9c98; }
  .failures { margin: 8px 0 0 0; padding-left: 18px; font-size: 12px; color: #ff8c87; }
  .alert { background: #36191b; border: 1px solid #da3633; padding: 12px 16px; border-radius: 6px; margin-bottom: 20px; }
</style>
</head>
<body>
<header>
  <span class="badge">${overallOk ? 'PASS' : 'FAIL'}</span>
  ${hasSwNotice ? '<span class="badge sw">SW-XVFB</span>' : ''}
  <div>
    <h1 style="margin:0;font-size:20px;">pilot2d Verification Report</h1>
    <div style="font-size:12px;color:#9aa3b8;">Runner: ${escapeMarkup(telemetry.runner)} · Engine: ${escapeMarkup(telemetry.engineVersion)} · Seed: ${escapeMarkup(telemetry.seed)} · Resolution: ${escapeMarkup(telemetry.resolution[0])}×${escapeMarkup(telemetry.resolution[1])}</div>
  </div>
</header>
${swBannerHtml}
${runtimeFailures ? `<section class="alert"><strong>Gate Failures</strong><ul>${runtimeFailures}</ul></section>` : ''}
<section class="summary">
  <div class="metric"><div class="label">Avg FPS</div><div class="val">${escapeMarkup(telemetry.avgFps)}</div></div>
  <div class="metric"><div class="label">1% Low FPS</div><div class="val">${escapeMarkup(telemetry.onePercentLowFps)}</div></div>
  <div class="metric"><div class="label">Max Draw Calls</div><div class="val">${escapeMarkup(telemetry.maxDrawCalls)}</div></div>
  <div class="metric"><div class="label">Runtime Errors</div><div class="val">${escapeMarkup(telemetry.runtimeErrors)}</div></div>
  <div class="metric"><div class="label">Startup</div><div class="val">${escapeMarkup(telemetry.startupMs)} ms</div></div>
  <div class="metric"><div class="label">Checkpoints</div><div class="val">${loadedFrames.length}</div></div>
</section>
<section>
  <h2 style="font-size:14px;color:#9aa3b8;text-transform:uppercase;">Contact Sheet</h2>
  <img class="sheet" src="${sheetDataUri}" alt="pilot2d contact sheet"/>
</section>
${filmstripSectionHtml}
<section class="grid">
  ${htmlCards.join('\n  ')}
</section>
</body>
</html>
`;
  writeFileContained(outDir, 'report.html', htmlContent, 'utf8');

  const outputs = {
    contactSheetSvg: 'contact-sheet.svg',
    contactSheetPng: 'contact-sheet.png',
    reportHtml: 'report.html',
    ...(filmstripResults.length > 0
      ? {
          filmstrips: filmstripResults.map((f) => f.output),
          filmstripReports: filmstripResults.map((f) => f.reportFile),
        }
      : {}),
  };

  // 4. Optional replay.mp4 via ffmpeg libx264 (`shell: false`, zero temp files)
  if (video) {
    const mp4Path = mp4TargetPath;
    const secPerFrame = 2;
    const targetW = telemetry.resolution[0] % 2 === 0 ? telemetry.resolution[0] : telemetry.resolution[0] - 1;
    const targetH = telemetry.resolution[1] % 2 === 0 ? telemetry.resolution[1] : telemetry.resolution[1] - 1;
    const maxW = Math.min(1280, Math.max(2, targetW));
    const maxH = Math.min(720, Math.max(2, targetH));

    const ffmpegArgs = ['-y', '-hide_banner'];
    const filterParts = [];
    loadedFrames.forEach((entry, idx) => {
      ffmpegArgs.push('-loop', '1', '-t', String(secPerFrame), '-i', entry.absFrame);
      filterParts.push(
        `[${idx}:v]scale=${maxW}:${maxH}:force_original_aspect_ratio=decrease,pad=${maxW}:${maxH}:(ow-iw)/2:(oh-ih)/2:color=#0e1015,setsar=1,fps=30,format=yuv420p[v${idx}]`,
      );
    });
    const concatInputs = loadedFrames.map((_, idx) => `[v${idx}]`).join('');
    filterParts.push(`${concatInputs}concat=n=${loadedFrames.length}:v=1:a=0[vout]`);

    ffmpegArgs.push(
      '-filter_complex', filterParts.join(';'),
      '-map', '[vout]',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '23',
      '-movflags', '+faststart',
      mp4Path,
    );

    const res = spawnFileCapture('ffmpeg', ffmpegArgs);
    if (res.error || res.status !== 0) {
      throw new Pilot2DError(
        `ffmpeg replay.mp4 generation failed: ${res.error?.message ?? (res.stderr || '').trim()}`,
        2,
        'VIDEO_FAILED',
      );
    }
    outputs.videoMp4 = 'replay.mp4';
  }

  return {
    ok: true,
    outDir,
    outputs,
    paths: {
      contactSheetSvg: sheetSvgPath,
      contactSheetPng: sheetPngPath,
      reportHtml: reportHtmlPath,
      ...(outputs.videoMp4 ? { videoMp4: path.join(outDir, outputs.videoMp4) } : {}),
    },
  };
}
