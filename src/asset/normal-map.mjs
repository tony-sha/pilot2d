import fs from 'node:fs';
import path from 'node:path';
import {
  assertNoNullByte,
  ensureDir,
  MAX_JSON_BYTES,
  parseSafeJson,
  Pilot2DError,
  readBinaryFileSafe,
  writeFileContained,
} from '../security/safe-io.mjs';
import { decodePng, encodePng } from '../imaging/png.mjs';
import {
  DEFAULT_NORMAL_BEVEL_PX,
  DEFAULT_NORMAL_DETAIL,
  DEFAULT_NORMAL_STRENGTH,
  DEFAULT_NORMAL_VOLUME,
  generateVolumeNormalMap,
} from '../imaging/normal-map.mjs';
import {
  NORMAL_MAP_REPORT_SCHEMA_URI,
  validateNormalMapReport,
} from '../schema/normal-map.mjs';

export const NORMAL_MAP_REPORT_FILE = 'normal-map-report.json';
export const NORMAL_MAP_MAX_BATCH_FILES = 256;
export const DEFAULT_NORMAL_SUFFIX = '_n';
const SAFE_NORMAL_SUFFIX_RE = /^[A-Za-z0-9_-]{1,32}$/;

export function validateNormalMapSuffix(suffix) {
  if (typeof suffix !== 'string' || suffix.length === 0) {
    throw new Pilot2DError('--suffix must be a non-empty string matching ^[A-Za-z0-9_-]{1,32}$', 2, 'USAGE_ERROR');
  }
  assertNoNullByte(suffix, '--suffix');
  if (suffix.startsWith('-') || !SAFE_NORMAL_SUFFIX_RE.test(suffix)) {
    throw new Pilot2DError(
      '--suffix must contain only safe filename characters [A-Za-z0-9_-] (1..32 chars) and must not start with "-"',
      2,
      'USAGE_ERROR',
    );
  }
  return suffix;
}

const MAC_SYSTEM_SYMLINKS = new Map([
  ['/var', '/private/var'],
  ['/tmp', '/private/tmp'],
  ['/etc', '/private/etc'],
]);

function isAllowedSystemSymlink(candidatePath) {
  if (process.platform !== 'darwin') return false;
  const expectedTarget = MAC_SYSTEM_SYMLINKS.get(candidatePath);
  if (!expectedTarget) return false;
  try {
    const linkTarget = fs.readlinkSync(candidatePath);
    const resolvedTarget = path.resolve(path.dirname(candidatePath), linkTarget);
    return resolvedTarget === expectedTarget;
  } catch {
    return false;
  }
}

/**
 * Reject NUL bytes, Windows/backslash traversal, parent `..` traversal in raw input,
 * and ANY symlink on ancestors or leaf (allowing only macOS root /var,/tmp,/etc system aliases).
 */
export function assertNoSymlinkPathChain(rawPath, label, { mustExist = false } = {}) {
  assertNoNullByte(rawPath, label);
  if (rawPath.includes('\\')) {
    throw new Pilot2DError(`Path containment violation: disallowed backslash syntax in ${label}`, 2, 'PATH_TRAVERSAL');
  }
  const rawSegments = rawPath.split('/');
  if (rawSegments.some((seg) => seg === '..')) {
    throw new Pilot2DError(`Path containment violation: parent traversal ("..") rejected for ${label}`, 2, 'PATH_TRAVERSAL');
  }

  const resolved = path.resolve(rawPath);
  const parsed = path.parse(resolved);
  const relSegments = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cursor = parsed.root;
  let lastStat = null;

  for (let i = 0; i < relSegments.length; i += 1) {
    const isLeaf = i === relSegments.length - 1;
    cursor = path.join(cursor, relSegments[i]);
    let stat;
    try {
      stat = fs.lstatSync(cursor);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        if (mustExist) {
          throw new Pilot2DError(`File or directory not found for ${label}`, 2, 'ENOENT');
        }
        lastStat = null;
        break;
      }
      throw new Pilot2DError(`Cannot inspect ${label} (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
    }
    if (stat.isSymbolicLink()) {
      if (!isLeaf && isAllowedSystemSymlink(cursor)) {
        lastStat = null;
        continue;
      }
      throw new Pilot2DError(
        `Path containment violation: refusing symlink in ${label} path`,
        2,
        'SYMLINK_ESCAPE',
      );
    }
    lastStat = stat;
  }

  return { resolved, stat: lastStat };
}

/**
 * Safely read & parse JSON rejecting symlinks on both leaf and ancestors.
 */
export function readJsonNoSymlinkSafe(filePath) {
  const { resolved, stat } = assertNoSymlinkPathChain(filePath, 'JSON file', { mustExist: true });
  if (!stat || !stat.isFile()) {
    throw new Pilot2DError(`Expected regular file for JSON input`, 2, 'NOT_FILE');
  }
  if (stat.size > MAX_JSON_BYTES) {
    throw new Pilot2DError(`JSON file exceeds maximum allowed size of ${MAX_JSON_BYTES} bytes`, 1, 'JSON_TOO_LARGE');
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  return parseSafeJson(raw, path.basename(resolved));
}

function pngHasTrnsChunk(buffer) {
  let offset = 8;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    if (offset + 12 + length > buffer.length) break;
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (type === 'tRNS') return true;
    if (type === 'IEND') break;
    offset += 12 + length;
  }
  return false;
}

function loadSpritePngForNormalMap(filePath, label) {
  const { resolved, stat } = assertNoSymlinkPathChain(filePath, label, { mustExist: true });
  if (!stat || !stat.isFile()) {
    throw new Pilot2DError(`Expected regular PNG file for ${label}`, 2, 'NOT_FILE');
  }
  if (path.extname(resolved).toLowerCase() !== '.png') {
    throw new Pilot2DError(`Expected .png file for ${label}`, 2, 'INVALID_EXTENSION');
  }
  const raw = readBinaryFileSafe(resolved);
  const decoded = decodePng(raw);
  const hasAlpha = decoded.colorType === 4 || decoded.colorType === 6 || pngHasTrnsChunk(raw);
  if (!hasAlpha) {
    throw new Pilot2DError(
      `PNG "${path.basename(resolved)}" has no alpha channel (colorType=${decoded.colorType}); normal-map requires RGBA/GA or tRNS transparency`,
      2,
      'MISSING_ALPHA',
    );
  }
  return { resolved, image: decoded, hasAlpha };
}

function defaultNormalOutputName(fileName, suffix = DEFAULT_NORMAL_SUFFIX) {
  const base = path.basename(fileName, path.extname(fileName));
  return `${base}${suffix}.png`;
}

function normalizeCollisionKey(absPath) {
  const resolved = path.resolve(absPath);
  if (process.platform === 'darwin' || process.platform === 'win32') {
    return resolved.toLowerCase();
  }
  return resolved;
}

/**
 * CLI/API entry point for `pilot2d asset normal-map`.
 * Supports single RGBA PNG or batch directory mode, rejecting symlinks, path traversal,
 * non-PNG files, and PNGs without an alpha channel.
 */
export function runAssetNormalMap({
  inputPath,
  outPath,
  volume = DEFAULT_NORMAL_VOLUME,
  detail = DEFAULT_NORMAL_DETAIL,
  strength = DEFAULT_NORMAL_STRENGTH,
  bevelPx = DEFAULT_NORMAL_BEVEL_PX,
  invertY = false,
  preserveAlpha = true,
  suffix = DEFAULT_NORMAL_SUFFIX,
  reportPath = null,
} = {}) {
  if (!inputPath || !outPath) {
    throw new Pilot2DError('Both --input and --out are required', 2, 'USAGE_ERROR');
  }
  const safeSuffix = validateNormalMapSuffix(suffix);
  if (!Number.isFinite(volume) || volume < 0 || volume > 2) {
    throw new Pilot2DError('--volume must be a number in [0, 2]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(detail) || detail < 0 || detail > 2) {
    throw new Pilot2DError('--detail must be a number in [0, 2]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(strength) || strength < 0.1 || strength > 8.0) {
    throw new Pilot2DError('--strength must be a number in [0.1, 8.0]', 2, 'USAGE_ERROR');
  }
  if (!Number.isInteger(bevelPx) || bevelPx < 2 || bevelPx > 128) {
    throw new Pilot2DError('--bevel-px must be an integer in [2, 128]', 2, 'USAGE_ERROR');
  }

  const inputInfo = assertNoSymlinkPathChain(inputPath, '--input', { mustExist: true });
  const outInfo = assertNoSymlinkPathChain(outPath, '--out', { mustExist: false });
  // Validate --report against symlinks/traversal BEFORE writing any output PNGs
  const prevalidatedReportInfo = reportPath
    ? assertNoSymlinkPathChain(reportPath, '--report', { mustExist: false })
    : null;

  const outputs = [];
  let mode = 'single';
  let reportDir = null;
  let reportFileName = NORMAL_MAP_REPORT_FILE;

  if (inputInfo.stat.isDirectory()) {
    mode = 'batch';
    if (outInfo.stat && !outInfo.stat.isDirectory()) {
      throw new Pilot2DError('--out must be a directory when --input is a directory', 2, 'NOT_DIR');
    }

    const entries = fs.readdirSync(inputInfo.resolved, { withFileTypes: true });
    const pngNames = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const absEntry = path.join(inputInfo.resolved, entry.name);
      const st = fs.lstatSync(absEntry);
      if (st.isSymbolicLink()) {
        throw new Pilot2DError(
          `Path containment violation: refusing symlink inside input directory ("${entry.name}")`,
          2,
          'SYMLINK_ESCAPE',
        );
      }
      if (st.isFile() && path.extname(entry.name).toLowerCase() === '.png') {
        pngNames.push(entry.name);
      }
    }
    pngNames.sort((a, b) => a.localeCompare(b));

    if (pngNames.length === 0) {
      throw new Pilot2DError('No .png files found in --input directory', 2, 'EMPTY_INPUT');
    }
    if (pngNames.length > NORMAL_MAP_MAX_BATCH_FILES) {
      throw new Pilot2DError(
        `Batch input exceeds maximum of ${NORMAL_MAP_MAX_BATCH_FILES} PNG files`,
        2,
        'TOO_MANY_FILES',
      );
    }

    // Phase 1: check all input/output collisions and validate every PNG BEFORE any disk write
    const inputKeys = new Set(
      pngNames.map((name) => normalizeCollisionKey(path.join(inputInfo.resolved, name))),
    );
    const seenOutputKeys = new Map();
    const plannedJobs = [];
    for (const name of pngNames) {
      const spritePath = path.join(inputInfo.resolved, name);
      const outFileName = defaultNormalOutputName(name, safeSuffix);
      const outFilePath = path.join(outInfo.resolved, outFileName);
      const outKey = normalizeCollisionKey(outFilePath);
      if (inputKeys.has(outKey)) {
        throw new Pilot2DError(
          `Output path collides with input file ("${outFileName}")`,
          2,
          'PATH_COLLISION',
        );
      }
      if (seenOutputKeys.has(outKey)) {
        throw new Pilot2DError(
          `Duplicate batch output path collision between "${seenOutputKeys.get(outKey)}" and "${name}" ("${outFileName}")`,
          2,
          'PATH_COLLISION',
        );
      }
      seenOutputKeys.set(outKey, name);
      const { image, hasAlpha } = loadSpritePngForNormalMap(spritePath, `--input/${name}`);
      plannedJobs.push({ name, outFileName, image, hasAlpha });
    }

    // Phase 2: all validations succeeded; create output directory and write PNGs
    ensureDir(outInfo.resolved);
    reportDir = outInfo.resolved;

    for (const job of plannedJobs) {
      const res = generateVolumeNormalMap(job.image, {
        volume,
        detail,
        strength,
        bevelPx,
        invertY,
        preserveAlpha,
      });
      writeFileContained(outInfo.resolved, job.outFileName, encodePng(res.image));
      outputs.push({
        sourceFile: job.name,
        outputFile: job.outFileName,
        width: res.meta.width,
        height: res.meta.height,
        minZ: res.meta.minZ,
        meanZ: res.meta.meanZ,
        unitNormalPct: res.meta.unitNormalPct,
        transparentNeutralPct: res.meta.transparentNeutralPct,
        insidePixels: res.meta.insidePixels,
        transparentPixels: res.meta.transparentPixels,
        nonFlatPct: res.meta.nonFlatPct,
        hasAlpha: job.hasAlpha,
      });
    }
  } else if (inputInfo.stat.isFile()) {
    mode = 'single';
    const { image, hasAlpha } = loadSpritePngForNormalMap(inputInfo.resolved, '--input');
    const sourceBase = path.basename(inputInfo.resolved);
    const treatOutAsDir =
      (outInfo.stat && outInfo.stat.isDirectory()) ||
      outPath.endsWith(path.sep) ||
      outPath.endsWith('/') ||
      path.extname(outInfo.resolved).toLowerCase() !== '.png';

    let outDir;
    let outFileName;
    if (treatOutAsDir) {
      if (outInfo.stat && !outInfo.stat.isDirectory()) {
        throw new Pilot2DError('--out must be a .png file or directory', 2, 'INVALID_OUTPUT');
      }
      outDir = outInfo.resolved;
      outFileName = defaultNormalOutputName(sourceBase, safeSuffix);
    } else {
      outDir = path.dirname(outInfo.resolved);
      outFileName = path.basename(outInfo.resolved);
    }
    const finalOutPath = path.join(outDir, outFileName);
    if (normalizeCollisionKey(finalOutPath) === normalizeCollisionKey(inputInfo.resolved)) {
      throw new Pilot2DError(
        `Refusing to overwrite input file ("${sourceBase}") with normal-map output`,
        2,
        'PATH_COLLISION',
      );
    }
    ensureDir(outDir);
    reportDir = outDir;

    const res = generateVolumeNormalMap(image, {
      volume,
      detail,
      strength,
      bevelPx,
      invertY,
      preserveAlpha,
    });
    writeFileContained(outDir, outFileName, encodePng(res.image));
    outputs.push({
      sourceFile: sourceBase,
      outputFile: outFileName,
      width: res.meta.width,
      height: res.meta.height,
      minZ: res.meta.minZ,
      meanZ: res.meta.meanZ,
      unitNormalPct: res.meta.unitNormalPct,
      transparentNeutralPct: res.meta.transparentNeutralPct,
      insidePixels: res.meta.insidePixels,
      transparentPixels: res.meta.transparentPixels,
      nonFlatPct: res.meta.nonFlatPct,
      hasAlpha,
    });
  } else {
    throw new Pilot2DError('--input must be a regular PNG file or directory', 2, 'NOT_FILE');
  }

  const globalMinZ = Math.min(...outputs.map((o) => o.minZ));
  const globalUnitPct = Math.min(...outputs.map((o) => o.unitNormalPct));
  const globalNeutralPct = Math.min(...outputs.map((o) => o.transparentNeutralPct));
  const ok = globalMinZ > 0.55 && globalUnitPct === 100 && globalNeutralPct === 100;

  const report = {
    $schema: NORMAL_MAP_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    ok,
    mode,
    params: {
      volume,
      detail,
      strength,
      bevelPx,
      invertY,
      convention: invertY ? 'directx' : 'opengl',
      preserveAlpha,
    },
    totalFiles: outputs.length,
    minZ: Number(globalMinZ.toFixed(4)),
    unitNormalPct: Number(globalUnitPct.toFixed(2)),
    transparentNeutralPct: Number(globalNeutralPct.toFixed(2)),
    outputs,
  };

  const validation = validateNormalMapReport(report);
  if (!validation.ok) {
    throw new Pilot2DError(
      `Internal error: generated invalid normal-map-report (${validation.errors.map((e) => e.message).join('; ')})`,
      2,
      'REPORT_INVALID',
    );
  }

  if (prevalidatedReportInfo) {
    reportDir = path.dirname(prevalidatedReportInfo.resolved);
    reportFileName = path.basename(prevalidatedReportInfo.resolved);
    ensureDir(reportDir);
  }
  const writtenReportPath = writeFileContained(
    reportDir,
    reportFileName,
    JSON.stringify(report, null, 2) + '\n',
    'utf8',
  );

  return {
    ok,
    exitCode: ok ? 0 : 1,
    report,
    reportFile: path.basename(writtenReportPath),
  };
}
