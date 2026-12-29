import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertNoNullByte,
  ensureDir,
  Pilot2DError,
  readBinaryFileSafe,
  resolveContainedPath,
  spawnFileCapture,
  writeFileContained,
} from '../security/safe-io.mjs';
import { DEFAULT_IGNORE_GLOBS, DEFAULT_SCAN_GLOBS } from '../schema/de-ai.mjs';
import {
  extractGdScriptStrings,
  extractJsonStringsWithLines,
  extractProjectGodotStrings,
  extractTscnStrings,
  matchGlob,
} from '../lint/de-ai.mjs';
import {
  FONT_SUBSET_REPORT_SCHEMA_URI,
  validateFontSubsetReport,
} from '../schema/font-subset.mjs';

const ALWAYS_SKIP_DIRS = new Set(['.git', '.godot', 'node_modules']);
const MAX_FONT_BYTES = 128 * 1024 * 1024; // 128 MiB
const PUBLIC_PYPI_INDEX = 'https://pypi.org/simple';

// Unambiguous proprietary commercial/system font families (checked on nameId 1/4/6)
// and hard-blocked proprietary foundries/families (checked on all name records).
const PROPRIETARY_FAMILY_PATTERNS =
  /(pingfang|hiragino|\bsf\s+pro\b|\bsf\s+compact\b|apple\s+sd|apple\s+symbols|apple\s+color\s+emoji|microsoft\s+yahei|microsoft\s+jhenghei|\bsimsun\b|\bsimhei\b|\bsegoe(?:\s+ui)?\b|\bcalibri\b|\bconsolas\b|\barial\b|\btimes\s+new\s+roman\b|\bfounder\b|方正|\bhanyi\b|汉仪|\bfz[a-z]{2,}\b)/i;

const HARD_PROPRIETARY_VENDOR_PATTERNS =
  /(pingfang|hiragino|\bsf\s+pro\b|\bsf\s+compact\b|apple\s+sd|apple\s+symbols|apple\s+color\s+emoji|microsoft\s+yahei|microsoft\s+jhenghei|\bsimsun\b|\bsimhei\b|\bsegoe\s+ui\b|\bcalibri\b|\bconsolas\b|\bfounder\b|方正|\bhanyi\b|汉仪)/i;

// Commercial foundry names that may also publish genuine SIL OFL / Apache-2.0 / MIT fonts
// (e.g. Adobe Source Han Sans, Google Noto fonts authored by Monotype):
// allowed ONLY when accompanied by a verified non-negated open-source license in nameId 13/14.
const COMMERCIAL_FOUNDRY_PATTERNS = /(\bmonotype\b|\bapple\b|\badobe\b|\bmicrosoft\b)/i;

const OPEN_LICENSE_NAME_RE =
  /(sil\s+open\s+font\s+license|scripts\.sil\.org\/ofl|openfontlicense\.org|apache\s+license,?\s+version\s+2(?:\.0)?|\bmit\s+license\b)/i;

const NEGATED_LICENSE_RE =
  /\b(?:not|no|never|without|non[- ]?)\b[^.\n]{0,40}\b(?:sil\s+open\s+font\s+license|open\s+font\s+license|\bofl\b|apache|mit)\b/i;

const PROPRIETARY_CLAIM_RE =
  /\b(?:proprietary|commercial\s+license|not\s+for\s+redistribution|do\s+not\s+redistribute)\b/i;

const OPEN_LICENSE_FILE_RE =
  /(sil\s+open\s+font\s+license|apache\s+license,?\s+version\s+2(?:\.0)?|permission\s+is\s+hereby\s+granted,\s+free\s+of\s+charge)/i;

export function getFontVenvDir() {
  return path.join(os.homedir(), '.cache', 'pilot2d', 'font-venv');
}

export function getFontVenvPythonPath() {
  const venv = getFontVenvDir();
  return process.platform === 'win32'
    ? path.join(venv, 'Scripts', 'python.exe')
    : path.join(venv, 'bin', 'python');
}

export function getPyftsubsetPath() {
  const venv = getFontVenvDir();
  return process.platform === 'win32'
    ? path.join(venv, 'Scripts', 'pyftsubset.exe')
    : path.join(venv, 'bin', 'pyftsubset');
}

function findUvBinary(explicitUv = null) {
  const candidates = [];
  if (explicitUv) candidates.push(explicitUv);
  candidates.push('uv', path.join(os.homedir(), '.local', 'bin', 'uv'));
  for (const cand of candidates) {
    if (cand.startsWith('/') && !fs.existsSync(cand)) continue;
    const probe = spawnFileCapture(cand, ['--version'], { timeout: 5000 });
    if (!probe.error && probe.status === 0) {
      const line = `${probe.stdout || ''}\n${probe.stderr || ''}`.trim().split('\n')[0] ?? null;
      return { path: cand, version: line };
    }
  }
  return { path: null, version: null };
}

function sanitizeSlug(projectDir) {
  const base = path.basename(path.resolve(projectDir));
  const cleaned = base
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, '-')
    .replaceAll(/\.{2,}/g, '.')
    .replaceAll(/^[._-]+|[._-]+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'project';
}

function redactHostText(str) {
  return String(str ?? '')
    .replaceAll(/\/Users\/[^\s"'`)]+/g, '<host-path>')
    .replaceAll(/\/home\/[^\s"'`)]+/g, '<host-path>');
}

function formatCodepoint(cp) {
  return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
}

function decodeUtf16Be(buf) {
  const usable = buf.length - (buf.length % 2);
  let out = '';
  for (let i = 0; i < usable; i += 2) {
    out += String.fromCharCode((buf[i] << 8) | buf[i + 1]);
  }
  return out;
}

function decodeNameString(buf, platformId, encodingId) {
  if (platformId === 0 || platformId === 3) {
    return decodeUtf16Be(buf).replaceAll('\0', '').trim();
  }
  if (platformId === 1 && encodingId === 0) {
    // MacRoman subset (ASCII + common Latin-1 punctuation)
    return buf.toString('latin1').replaceAll('\0', '').trim();
  }
  // Safe ASCII/UTF-8 fallback
  return buf.toString('utf8').replaceAll('\0', '').trim();
}

function parseNameTable(buf, tableOffset, tableLength) {
  if (tableOffset + 6 > buf.length || tableLength < 6) {
    return { records: [], fields: { copyright: null, family: null, manufacturer: null, license: null, licenseUrl: null } };
  }
  const count = buf.readUInt16BE(tableOffset + 2);
  const stringOffset = buf.readUInt16BE(tableOffset + 4);
  const recStart = tableOffset + 6;
  const maxRecEnd = Math.min(buf.length, tableOffset + tableLength);
  if (recStart + count * 12 > maxRecEnd) {
    return { records: [], fields: { copyright: null, family: null, manufacturer: null, license: null, licenseUrl: null } };
  }

  // Collect ALL records across ALL platforms, encodings, and languages for identity & license IDs
  const targetIds = new Set([0, 1, 4, 6, 8, 13, 14]);
  const records = [];
  const bestById = new Map();

  const scoreRecord = (platformId, languageId) => {
    if (platformId === 3 && languageId === 0x0409) return 4;
    if (platformId === 3) return 3;
    if (platformId === 0) return 2;
    if (platformId === 1 && languageId === 0) return 1;
    return 0;
  };

  for (let i = 0; i < count; i += 1) {
    const pos = recStart + i * 12;
    const platformId = buf.readUInt16BE(pos);
    const encodingId = buf.readUInt16BE(pos + 2);
    const languageId = buf.readUInt16BE(pos + 4);
    const nameId = buf.readUInt16BE(pos + 6);
    const length = buf.readUInt16BE(pos + 8);
    const offset = buf.readUInt16BE(pos + 10);
    if (!targetIds.has(nameId)) continue;
    const sStart = tableOffset + stringOffset + offset;
    const sEnd = sStart + length;
    if (sStart < tableOffset || sEnd > maxRecEnd) continue;
    const value = decodeNameString(buf.subarray(sStart, sEnd), platformId, encodingId);
    if (!value) continue;
    const score = scoreRecord(platformId, languageId);
    records.push({ platformId, encodingId, languageId, nameId, value });
    const prev = bestById.get(nameId);
    if (!prev || score > prev.score) {
      bestById.set(nameId, { score, value });
    }
  }

  return {
    records,
    fields: {
      copyright: bestById.get(0)?.value ?? null,
      family: bestById.get(1)?.value ?? null,
      fullName: bestById.get(4)?.value ?? null,
      postScriptName: bestById.get(6)?.value ?? null,
      manufacturer: bestById.get(8)?.value ?? null,
      license: bestById.get(13)?.value ?? null,
      licenseUrl: bestById.get(14)?.value ?? null,
    },
  };
}

function throwMalformedFont(msg) {
  throw new Pilot2DError(`FONT_MALFORMED: ${msg}`, 2, 'FONT_MALFORMED');
}

function parseCmapFormat4(buf, subOffset, subEnd) {
  if (subOffset + 14 > subEnd) {
    throwMalformedFont('Truncated cmap format 4 header');
  }
  const segCountX2 = buf.readUInt16BE(subOffset + 6);
  const segCount = segCountX2 / 2;
  if (segCountX2 % 2 !== 0 || segCount <= 0) {
    throwMalformedFont(`Invalid cmap format 4 segCountX2 (${segCountX2})`);
  }
  const endCodeOff = subOffset + 14;
  const startCodeOff = endCodeOff + segCountX2 + 2;
  const idDeltaOff = startCodeOff + segCountX2;
  const idRangeOffsetOff = idDeltaOff + segCountX2;
  if (idRangeOffsetOff + segCountX2 > subEnd) {
    throwMalformedFont('Truncated cmap format 4 segment arrays');
  }

  const ranges = [];
  let prevEndCode = -1;
  let sawSentinel = false;
  let mappedCount = 0;

  for (let i = 0; i < segCount; i += 1) {
    const endCode = buf.readUInt16BE(endCodeOff + i * 2);
    const startCode = buf.readUInt16BE(startCodeOff + i * 2);
    if (startCode > endCode) {
      throwMalformedFont(`cmap format 4 segment ${i} has startCode (${startCode}) > endCode (${endCode})`);
    }
    if (i > 0 && startCode <= prevEndCode) {
      throwMalformedFont(`cmap format 4 segments overlap or are unsorted at segment ${i} (${startCode} <= ${prevEndCode})`);
    }
    prevEndCode = endCode;

    if (startCode === 0xffff && endCode === 0xffff) {
      sawSentinel = true;
      break;
    }

    const idDelta = buf.readInt16BE(idDeltaOff + i * 2);
    const idRangeOffset = buf.readUInt16BE(idRangeOffsetOff + i * 2);
    if (idRangeOffset === 0) {
      let runStart = null;
      for (let cp = startCode; cp <= endCode; cp += 1) {
        const gid = (cp + idDelta) & 0xffff;
        if (gid !== 0) {
          mappedCount += 1;
          if (mappedCount > 65536) {
            throwMalformedFont('cmap format 4 exceeded BMP codepoint cap (65536)');
          }
          if (runStart === null) runStart = cp;
        } else if (runStart !== null) {
          ranges.push([runStart, cp - 1]);
          runStart = null;
        }
      }
      if (runStart !== null) ranges.push([runStart, endCode]);
    } else {
      const roPos = idRangeOffsetOff + i * 2;
      const firstGPos = roPos + idRangeOffset;
      const lastGPos = firstGPos + (endCode - startCode) * 2;
      if (firstGPos < subOffset || lastGPos + 2 > subEnd) {
        throwMalformedFont(`cmap format 4 glyphIdArray out of bounds at segment ${i}`);
      }
      let runStart = null;
      for (let cp = startCode; cp <= endCode; cp += 1) {
        const gPos = firstGPos + (cp - startCode) * 2;
        const rawGid = buf.readUInt16BE(gPos);
        const gid = rawGid === 0 ? 0 : (rawGid + idDelta) & 0xffff;
        if (gid !== 0) {
          mappedCount += 1;
          if (mappedCount > 65536) {
            throwMalformedFont('cmap format 4 exceeded BMP codepoint cap (65536)');
          }
          if (runStart === null) runStart = cp;
        } else if (runStart !== null) {
          ranges.push([runStart, cp - 1]);
          runStart = null;
        }
      }
      if (runStart !== null) ranges.push([runStart, endCode]);
    }
  }

  if (!sawSentinel) {
    throwMalformedFont('cmap format 4 missing required 0xFFFF sentinel segment');
  }
  return ranges;
}

function parseCmapFormat12(buf, subOffset, subEnd) {
  if (subOffset + 16 > subEnd) {
    throwMalformedFont('Truncated cmap format 12 header');
  }
  const numGroups = buf.readUInt32BE(subOffset + 12);
  const groupsStart = subOffset + 16;
  if (groupsStart + numGroups * 12 > subEnd) {
    throwMalformedFont('Truncated cmap format 12 group array');
  }
  const ranges = [];
  let prevEndChar = -1;
  let mappedCount = 0;

  for (let i = 0; i < numGroups; i += 1) {
    const pos = groupsStart + i * 12;
    const startChar = buf.readUInt32BE(pos);
    const endChar = buf.readUInt32BE(pos + 4);
    const startGlyph = buf.readUInt32BE(pos + 8);
    if (startChar > endChar || endChar > 0x10ffff) {
      throwMalformedFont(`cmap format 12 group ${i} has invalid range [${startChar}, ${endChar}]`);
    }
    if (i > 0 && startChar <= prevEndChar) {
      throwMalformedFont(`cmap format 12 groups overlap or are unsorted at group ${i} (${startChar} <= ${prevEndChar})`);
    }
    prevEndChar = endChar;
    const effectiveStart = startGlyph === 0 ? startChar + 1 : startChar;
    if (effectiveStart > endChar) continue;
    mappedCount += endChar - effectiveStart + 1;
    if (mappedCount > 1114112) {
      throwMalformedFont('cmap format 12 exceeded Unicode codepoint cap (1114112)');
    }
    ranges.push([effectiveStart, endChar]);
  }
  return ranges;
}

function mergeRanges(ranges) {
  if (ranges.length === 0) return [];
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [[ranges[0][0], ranges[0][1]]];
  for (let i = 1; i < ranges.length; i += 1) {
    const last = merged[merged.length - 1];
    const cur = ranges[i];
    if (cur[0] <= last[1] + 1) {
      if (cur[1] > last[1]) last[1] = cur[1];
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

function parseCmapTable(buf, tableOffset, tableLength) {
  if (tableOffset + 4 > buf.length || tableLength < 4) {
    return { hasCmap: false, ranges: [], codepointCount: 0 };
  }
  const tableEnd = Math.min(buf.length, tableOffset + tableLength);
  const numTables = buf.readUInt16BE(tableOffset + 2);
  if (tableOffset + 4 + numTables * 8 > tableEnd) {
    return { hasCmap: false, ranges: [], codepointCount: 0 };
  }

  let bestScore = -1;
  let bestRanges = [];
  const candidates = [];

  for (let i = 0; i < numTables; i += 1) {
    const recOff = tableOffset + 4 + i * 8;
    const platformId = buf.readUInt16BE(recOff);
    const encodingId = buf.readUInt16BE(recOff + 2);
    const subOffsetRel = buf.readUInt32BE(recOff + 4);
    const subOffset = tableOffset + subOffsetRel;
    if (subOffset + 4 > tableEnd) continue;
    const format = buf.readUInt16BE(subOffset);

    let score = -1;
    if (format === 12 && platformId === 3 && encodingId === 10) score = 6;
    else if (format === 12 && platformId === 0 && encodingId === 4) score = 5;
    else if (format === 12) score = 4;
    else if (format === 4 && platformId === 3 && encodingId === 1) score = 3;
    else if (format === 4 && platformId === 0) score = 2;
    else if (format === 4) score = 1;
    if (score >= 0) {
      candidates.push({ score, format, subOffset });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  for (const cand of candidates) {
    if (cand.score < bestScore) break;
    if (cand.format === 12) {
      if (cand.subOffset + 12 > tableEnd) continue;
      const len = buf.readUInt32BE(cand.subOffset + 4);
      const subEnd = Math.min(tableEnd, cand.subOffset + len);
      const r = parseCmapFormat12(buf, cand.subOffset, subEnd);
      if (r.length > 0) {
        bestScore = cand.score;
        bestRanges = r;
        break;
      }
    } else if (cand.format === 4) {
      if (cand.subOffset + 4 > tableEnd) continue;
      const len = buf.readUInt16BE(cand.subOffset + 2);
      const subEnd = Math.min(tableEnd, cand.subOffset + len);
      const r = parseCmapFormat4(buf, cand.subOffset, subEnd);
      if (r.length > 0) {
        bestScore = cand.score;
        bestRanges = r;
        break;
      }
    }
  }

  const merged = mergeRanges(bestRanges);
  let total = 0;
  for (const [s, e] of merged) {
    total += e - s + 1;
  }
  return {
    hasCmap: candidates.length > 0,
    ranges: merged,
    codepointCount: total,
  };
}

function makeRangeLookup(ranges) {
  return (cp) => {
    let lo = 0;
    let hi = ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const [s, e] = ranges[mid];
      if (cp < s) hi = mid - 1;
      else if (cp > e) lo = mid + 1;
      else return true;
    }
    return false;
  };
}

/**
 * Pure-Node OpenType SFNT (`TTF`/`OTF`/`TTC`) metadata, license, proprietary-font,
 * and `cmap` (format 4 + format 12) parser.
 */
export function inspectOpenTypeMetadata(fontPathOrBuffer) {
  const buf = Buffer.isBuffer(fontPathOrBuffer)
    ? fontPathOrBuffer
    : readBinaryFileSafe(fontPathOrBuffer, MAX_FONT_BYTES);

  if (buf.length < 12) {
    throw new Pilot2DError('Invalid font binary: file too short for SFNT header', 2, 'INVALID_FONT');
  }

  const tagAscii = buf.subarray(0, 4).toString('latin1');
  const tagUint = buf.readUInt32BE(0);
  let isCollection = false;
  let fontCount = 1;
  let sfntOffset = 0;
  let format = 'ttf';

  if (tagAscii === 'ttcf') {
    isCollection = true;
    if (buf.length < 16) {
      throw new Pilot2DError('Invalid TTC font collection header', 2, 'INVALID_FONT');
    }
    fontCount = buf.readUInt32BE(8);
    if (fontCount < 1 || 12 + fontCount * 4 > buf.length) {
      throw new Pilot2DError('Corrupt TTC font collection directory', 2, 'INVALID_FONT');
    }
    sfntOffset = buf.readUInt32BE(12);
    format = 'ttc';
  } else if (tagUint === 0x00010000 || tagAscii === 'true') {
    format = 'ttf';
  } else if (tagAscii === 'OTTO') {
    format = 'otf';
  } else {
    throw new Pilot2DError(
      `Unsupported font header magic "${tagAscii.replaceAll(/[^\x20-\x7e]/g, '?')}": expected TTF, OTF, or TTC`,
      2,
      'INVALID_FONT',
    );
  }

  if (sfntOffset + 12 > buf.length) {
    throw new Pilot2DError('Invalid SFNT offset in font file', 2, 'INVALID_FONT');
  }

  const numTables = buf.readUInt16BE(sfntOffset + 4);
  if (sfntOffset + 12 + numTables * 16 > buf.length) {
    throw new Pilot2DError('Truncated SFNT table directory', 2, 'INVALID_FONT');
  }

  const tables = {};
  for (let i = 0; i < numTables; i += 1) {
    const pos = sfntOffset + 12 + i * 16;
    const tag = buf.subarray(pos, pos + 4).toString('latin1');
    const offset = buf.readUInt32BE(pos + 8);
    const length = buf.readUInt32BE(pos + 12);
    if (offset + length <= buf.length) {
      tables[tag] = { offset, length };
    }
  }

  const nameParsed = tables.name
    ? parseNameTable(buf, tables.name.offset, tables.name.length)
    : { records: [], fields: { copyright: null, family: null, manufacturer: null, license: null, licenseUrl: null } };

  const cmapParsed = tables.cmap
    ? parseCmapTable(buf, tables.cmap.offset, tables.cmap.length)
    : { hasCmap: false, ranges: [], codepointCount: 0 };

  const { copyright, family, fullName, postScriptName, manufacturer, license, licenseUrl } = nameParsed.fields;

  // Inspect EVERY collected name record across ALL platforms, encodings, and languages
  let negatedLicenseMatch = null;
  let proprietaryClaimMatch = null;
  let hardPropMatch = null;
  let vendorPropMatch = null;
  let licenseDetected = null;
  let licenseTableVerified = false;

  for (const rec of nameParsed.records) {
    const val = rec.value;
    if (!negatedLicenseMatch) {
      const neg = val.match(NEGATED_LICENSE_RE);
      if (neg) negatedLicenseMatch = neg[0];
    }
    if (!proprietaryClaimMatch) {
      const claim = val.match(PROPRIETARY_CLAIM_RE);
      if (claim) proprietaryClaimMatch = claim[0];
    }
    if (!hardPropMatch && (rec.nameId === 1 || rec.nameId === 4 || rec.nameId === 6)) {
      const fam = val.match(PROPRIETARY_FAMILY_PATTERNS);
      if (fam) hardPropMatch = fam[0];
    }
    if (!hardPropMatch) {
      const hp = val.match(HARD_PROPRIETARY_VENDOR_PATTERNS);
      if (hp) hardPropMatch = hp[0];
    }
    if (!vendorPropMatch) {
      const vp = val.match(COMMERCIAL_FOUNDRY_PATTERNS);
      if (vp) vendorPropMatch = vp[0];
    }
    if (rec.nameId === 13 || rec.nameId === 14) {
      const lm = val.match(OPEN_LICENSE_NAME_RE);
      if (lm && !NEGATED_LICENSE_RE.test(val)) {
        licenseTableVerified = true;
        if (!licenseDetected) licenseDetected = lm[0];
      }
    } else if (!licenseDetected && rec.nameId === 0) {
      const lm = val.match(OPEN_LICENSE_NAME_RE);
      if (lm && !NEGATED_LICENSE_RE.test(val)) {
        licenseDetected = lm[0];
      }
    }
  }

  if (negatedLicenseMatch) {
    licenseDetected = null;
    licenseTableVerified = false;
  }

  let proprietaryMatch = null;
  if (hardPropMatch) {
    proprietaryMatch = hardPropMatch;
  } else if (proprietaryClaimMatch) {
    proprietaryMatch = proprietaryClaimMatch;
  } else if (vendorPropMatch && (!licenseTableVerified || Boolean(negatedLicenseMatch))) {
    // Allow e.g. Adobe Source Han Sans or Google Noto fonts attributed to Monotype
    // ONLY when non-negated explicit OFL/Apache/MIT appears in nameID 13/14 and
    // zero proprietary family, proprietary claim, or negation claims appear in ANY record.
    proprietaryMatch = vendorPropMatch;
  }

  return {
    format,
    isCollection,
    fontCount,
    byteLength: buf.length,
    tables: Object.keys(tables).sort(),
    copyright,
    family,
    fullName,
    postScriptName,
    manufacturer,
    license,
    licenseUrl,
    nameRecords: nameParsed.records,
    licenseDetected,
    negatedLicenseMatch,
    proprietaryMatch,
    hasCmap: cmapParsed.hasCmap,
    cmapRanges: cmapParsed.ranges,
    codepointCount: cmapParsed.codepointCount,
    hasCodepoint: makeRangeLookup(cmapParsed.ranges),
  };
}

function addStringCodepoints(str, cpSet) {
  for (const ch of String(str ?? '')) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp < 0x20 || cp === 0x7f) continue;
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    cpSet.add(cp);
  }
}

function collectProjectFilesForCodepoints(resolvedProject, scanGlobs, ignoreGlobs) {
  const realRoot = fs.realpathSync(resolvedProject);
  const found = [];

  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (ALWAYS_SKIP_DIRS.has(entry.name)) continue;
      const absPath = path.join(dir, entry.name);
      const relPosix = path.relative(resolvedProject, absPath).split(path.sep).join('/');
      const stat = fs.lstatSync(absPath);

      if (stat.isSymbolicLink()) {
        if (ignoreGlobs.some((g) => matchGlob(g, relPosix))) continue;
        let realTarget;
        try {
          realTarget = fs.realpathSync(absPath);
        } catch {
          throw new Pilot2DError(
            `Path containment violation: dangling symlink "${relPosix}" in project directory`,
            2,
            'SYMLINK_ESCAPE',
          );
        }
        const relCheck = path.relative(realRoot, realTarget);
        if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          throw new Pilot2DError(
            `Path containment violation: symlink "${relPosix}" escapes project directory`,
            2,
            'SYMLINK_ESCAPE',
          );
        }
        continue;
      }

      if (stat.isDirectory()) {
        if (ignoreGlobs.some((g) => matchGlob(g, relPosix) || matchGlob(g, `${relPosix}/`))) continue;
        walk(absPath);
      } else if (stat.isFile()) {
        if (ignoreGlobs.some((g) => matchGlob(g, relPosix))) continue;
        if (!scanGlobs.some((g) => matchGlob(g, relPosix))) continue;
        resolveContainedPath(resolvedProject, relPosix, { mustExist: true });
        found.push({ relPosix, absPath });
      }
    }
  }

  walk(resolvedProject);
  return found;
}

/**
 * Recursively extract unique Unicode codepoints from project JSON, GDScript strings,
 * TSCN quoted strings, and `project.godot` strings.
 */
export function extractProjectCodepoints({
  projectDir,
  scanGlobs = DEFAULT_SCAN_GLOBS,
  ignoreGlobs = DEFAULT_IGNORE_GLOBS,
  includeAscii = true,
  extraChars = '',
} = {}) {
  assertNoNullByte(projectDir, 'project directory');
  const resolvedProject = path.resolve(projectDir);
  if (!fs.existsSync(resolvedProject) || !fs.statSync(resolvedProject).isDirectory()) {
    throw new Pilot2DError(`Project directory not found: "${path.basename(resolvedProject)}"`, 2, 'ENOENT');
  }

  const files = collectProjectFilesForCodepoints(resolvedProject, scanGlobs, ignoreGlobs);

  const cpSet = new Set();
  if (includeAscii) {
    for (let cp = 0x20; cp <= 0x7e; cp += 1) {
      cpSet.add(cp);
    }
  }
  const extraSet = new Set();
  if (extraChars) {
    addStringCodepoints(extraChars, extraSet);
    for (const cp of extraSet) cpSet.add(cp);
  }

  for (const fileInfo of files) {
    const raw = fs.readFileSync(fileInfo.absPath, 'utf8');
    const baseName = path.posix.basename(fileInfo.relPosix);
    const ext = path.posix.extname(fileInfo.relPosix).toLowerCase();

    let entries = [];
    if (ext === '.json') {
      entries = extractJsonStringsWithLines(raw, fileInfo.relPosix);
    } else if (ext === '.gd') {
      entries = extractGdScriptStrings(raw);
    } else if (ext === '.tscn') {
      entries = extractTscnStrings(raw);
    } else if (baseName === 'project.godot') {
      entries = extractProjectGodotStrings(raw);
    } else {
      entries = [{ text: raw, line: 1 }];
    }

    for (const item of entries) {
      addStringCodepoints(item.text, cpSet);
    }
  }

  const codepoints = [...cpSet].sort((a, b) => a - b);
  let bmpCount = 0;
  let nonBmpCount = 0;
  for (const cp of codepoints) {
    if (cp <= 0xffff) bmpCount += 1;
    else nonBmpCount += 1;
  }

  return {
    codepoints,
    count: codepoints.length,
    bmpCount,
    nonBmpCount,
    includeAscii: Boolean(includeAscii),
    extraCharsCount: extraSet.size,
    filesScanned: files.length,
  };
}

/**
 * Read-only probe for isolated `~/.cache/pilot2d/font-venv` fonttools installation (`pilot2d doctor`).
 */
export function probeFontTools() {
  const pyPath = getFontVenvPythonPath();
  const subsetPath = getPyftsubsetPath();
  const installed = fs.existsSync(pyPath) && fs.existsSync(subsetPath);
  if (!installed) {
    return {
      installed: false,
      pyftsubsetReady: false,
      version: null,
      location: '~/.cache/pilot2d/font-venv',
    };
  }
  const check = spawnFileCapture(pyPath, ['-c', 'import fontTools; print(fontTools.__version__)'], {
    timeout: 8000,
  });
  const ok = !check.error && check.status === 0;
  const version = ok ? (check.stdout || '').trim().split('\n')[0] || null : null;
  return {
    installed: true,
    pyftsubsetReady: ok,
    version,
    location: '~/.cache/pilot2d/font-venv',
  };
}

/**
 * Provision isolated `fonttools` inside `~/.cache/pilot2d/font-venv` using `uv`
 * and standard public PyPI (never touches global Python or `~/.npmrc`).
 */
export function setupFontToolsVenv({ dryRun = false, uvBin = null } = {}) {
  const venvDir = getFontVenvDir();
  const pyPath = getFontVenvPythonPath();
  const steps = [
    ['venv', venvDir],
    ['pip', 'install', '--python', pyPath, '--index-url', PUBLIC_PYPI_INDEX, 'fonttools'],
  ];

  const uv = findUvBinary(uvBin);
  const redactedCommands = steps.map(
    (args) => `uv ${args.map((a) => a.replace(os.homedir(), '~')).join(' ')}`,
  );

  if (dryRun) {
    return {
      ok: true,
      executed: false,
      dryRun: true,
      uvFound: Boolean(uv.path),
      uvVersion: uv.version,
      location: '~/.cache/pilot2d/font-venv',
      commands: redactedCommands,
      message: 'Dry-run complete: pass without --dry-run to provision isolated ~/.cache/pilot2d/font-venv.',
    };
  }

  if (!uv.path) {
    throw new Pilot2DError(
      'uv is required for isolated fonttools setup but was not found on PATH or ~/.local/bin/uv.',
      2,
      'UV_MISSING',
    );
  }

  ensureDir(path.dirname(venvDir));
  for (const args of steps) {
    const res = spawnFileCapture(uv.path, args, { timeout: 300_000 });
    if (res.error || res.status !== 0) {
      throw new Pilot2DError(
        `Font venv setup failed (uv ${args[0]}): ${redactHostText(res.error?.message ?? (res.stderr || '').trim())}`,
        2,
        'FONT_SETUP_FAILED',
      );
    }
  }

  const probe = probeFontTools();
  if (!probe.pyftsubsetReady) {
    throw new Pilot2DError(
      'fonttools installed but pyftsubset probe failed inside ~/.cache/pilot2d/font-venv',
      2,
      'FONT_SETUP_FAILED',
    );
  }

  return {
    ok: true,
    executed: true,
    dryRun: false,
    uvFound: true,
    uvVersion: uv.version,
    fontToolsVersion: probe.version,
    location: '~/.cache/pilot2d/font-venv',
    commands: redactedCommands,
    message: `Isolated fonttools ${probe.version} ready in ~/.cache/pilot2d/font-venv.`,
  };
}

function findAdjacentLicenseFile(fontPath) {
  const dir = path.dirname(path.resolve(fontPath));
  const candidates = ['OFL.txt', 'ofl.txt', 'LICENSE.txt', 'LICENSE', 'LICENSE.md'];
  for (const name of candidates) {
    const full = path.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (st.isFile() && !st.isSymbolicLink()) {
        return full;
      }
    } catch {
      // ignore missing candidates
    }
  }
  return null;
}

function verifyFontLicenseGate({ fontPath, meta, explicitLicenseFile, allowUnverifiedLicense, roleLabel }) {
  if (meta.proprietaryMatch && !allowUnverifiedLicense) {
    throw new Pilot2DError(
      `PROPRIETARY_FONT_BLOCKED: Refusing to subset proprietary/system ${roleLabel} font "${path.basename(fontPath)}" (matched "${meta.proprietaryMatch}"). Use an SIL OFL / Apache / MIT licensed font instead.`,
      2,
      'PROPRIETARY_FONT_BLOCKED',
    );
  }
  if (meta.negatedLicenseMatch && !allowUnverifiedLicense) {
    throw new Pilot2DError(
      `UNVERIFIED_FONT_LICENSE: ${roleLabel} font "${path.basename(fontPath)}" contains a negated license declaration ("${meta.negatedLicenseMatch}").`,
      2,
      'UNVERIFIED_FONT_LICENSE',
    );
  }

  let resolvedLicPath = null;
  let licFileValid = false;
  if (explicitLicenseFile) {
    assertNoNullByte(explicitLicenseFile, `${roleLabel} license file`);
    const absLic = path.resolve(explicitLicenseFile);
    const licStat = fs.lstatSync(absLic, { throwIfNoEntry: false });
    if (!licStat || !licStat.isFile()) {
      throw new Pilot2DError(
        `License file not found for ${roleLabel} font: "${path.basename(explicitLicenseFile)}"`,
        2,
        'LICENSE_MISSING',
      );
    }
    const licText = fs.readFileSync(absLic, 'utf8');
    const licNegated = NEGATED_LICENSE_RE.test(licText);
    licFileValid = !licNegated && OPEN_LICENSE_FILE_RE.test(licText);
    if (!licFileValid && !allowUnverifiedLicense) {
      throw new Pilot2DError(
        `Unrecognized or negated open-source license text in "${path.basename(explicitLicenseFile)}" (expected SIL Open Font License, Apache License Version 2, or MIT License).`,
        2,
        'UNVERIFIED_FONT_LICENSE',
      );
    }
    resolvedLicPath = absLic;
  } else {
    const adjacent = findAdjacentLicenseFile(fontPath);
    if (adjacent) {
      const licText = fs.readFileSync(adjacent, 'utf8');
      if (!NEGATED_LICENSE_RE.test(licText) && OPEN_LICENSE_FILE_RE.test(licText)) {
        resolvedLicPath = adjacent;
        licFileValid = true;
      }
    }
  }

  const nameVerified = Boolean(meta.licenseDetected);
  const licenseVerified = nameVerified || licFileValid;

  if (!licenseVerified && !allowUnverifiedLicense) {
    throw new Pilot2DError(
      `UNVERIFIED_FONT_LICENSE: ${roleLabel} font "${path.basename(fontPath)}" lacks a verified open-source license in its OpenType name table (ID 13/14) and no valid adjacent OFL.txt / --license-file was found.`,
      2,
      'UNVERIFIED_FONT_LICENSE',
    );
  }

  if (!resolvedLicPath && !allowUnverifiedLicense) {
    throw new Pilot2DError(
      `LICENSE_MISSING: No paired OFL.txt / LICENSE.txt found next to ${roleLabel} font "${path.basename(fontPath)}". Pass --${roleLabel === 'symbols' ? 'symbols-' : ''}license-file <OFL.txt> to ship the required license notice.`,
      2,
      'LICENSE_MISSING',
    );
  }

  return {
    licenseVerified,
    licenseSource: licFileValid
      ? path.basename(resolvedLicPath)
      : (nameVerified ? 'opentype-name-table' : 'unverified-override'),
    resolvedLicPath,
  };
}

function assertSafeOutputDir(outDir) {
  assertNoNullByte(outDir, 'output directory');
  const resolved = path.resolve(outDir);
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new Pilot2DError(
        'Path containment violation: refusing to write font subset output through symlink directory',
        2,
        'SYMLINK_ESCAPE',
      );
    }
    if (!stat.isDirectory()) {
      throw new Pilot2DError('Output path exists and is not a directory', 2, 'NOT_DIR');
    }
  } catch (err) {
    if (err instanceof Pilot2DError) throw err;
    if (err.code !== 'ENOENT') {
      throw new Pilot2DError(`Cannot inspect output directory: ${err.message}`, 2, 'IO_ERROR');
    }
  }
  return resolved;
}

function buildSubsetOutputFilename(fontPath) {
  const ext = path.extname(fontPath).toLowerCase() === '.ttc' ? '.ttf' : path.extname(fontPath).toLowerCase();
  const base = path.basename(fontPath, path.extname(fontPath));
  const safeStem = base.replaceAll(/[^A-Za-z0-9._-]+/g, '-').replaceAll(/^-+|-+$/g, '') || 'font';
  return `${safeStem}_subset${ext}`;
}

function invokePyftsubset({ pyftsubsetBin, inputFont, outputFile, codepoints }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-subset-'));
  try {
    const uniFile = path.join(tmpDir, 'unicodes.txt');
    const uniLines = codepoints.map((cp) => formatCodepoint(cp)).join('\n') + '\n';
    fs.writeFileSync(uniFile, uniLines, 'utf8');

    const tmpOut = path.join(tmpDir, path.basename(outputFile));
    const args = [
      inputFont,
      `--unicodes-file=${uniFile}`,
      `--output-file=${tmpOut}`,
      '--name-IDs=*',
      '--name-legacy',
      '--name-languages=*',
      '--layout-features=*',
      '--glyph-names',
      '--symbol-cmap',
      '--notdef-glyph',
      '--notdef-outline',
      '--recommended-glyphs',
    ];

    const res = spawnFileCapture(pyftsubsetBin, args, { timeout: 180_000 });
    if (res.error || res.status !== 0) {
      throw new Pilot2DError(
        `pyftsubset failed on "${path.basename(inputFont)}": ${redactHostText(res.error?.message ?? (res.stderr || res.stdout || '').trim())}`,
        2,
        'PYFTSUBSET_FAILED',
      );
    }
    return fs.readFileSync(tmpOut);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function buildFontEntry({
  fontPath,
  meta,
  licenseGate,
  outputFile = null,
  outputBuf = null,
  subsetCodepoints = 0,
}) {
  let outputMeta = null;
  let outputBytes = null;
  let reductionPct = null;
  let sha256 = null;
  let outputGlyphCodepoints = null;
  let copyrightPreserved = null;

  if (outputBuf) {
    outputBytes = outputBuf.length;
    reductionPct = meta.byteLength > 0
      ? Number((((meta.byteLength - outputBytes) / meta.byteLength) * 100).toFixed(2))
      : 0;
    sha256 = crypto.createHash('sha256').update(outputBuf).digest('hex');
    outputMeta = inspectOpenTypeMetadata(outputBuf);
    outputGlyphCodepoints = outputMeta.codepointCount;
    if (meta.copyright) {
      copyrightPreserved = Boolean(outputMeta.copyright && outputMeta.copyright.trim().length > 0);
    } else {
      copyrightPreserved = true;
    }
  }

  return {
    entry: {
      sourceName: path.basename(fontPath),
      outputFile,
      format: meta.format,
      family: meta.family ? redactHostText(meta.family) : null,
      manufacturer: meta.manufacturer ? redactHostText(meta.manufacturer) : null,
      copyright: meta.copyright ? redactHostText(meta.copyright) : null,
      license: meta.license ? redactHostText(meta.license) : null,
      licenseUrl: meta.licenseUrl ? redactHostText(meta.licenseUrl) : null,
      licenseVerified: licenseGate.licenseVerified,
      licenseSource: licenseGate.licenseSource,
      inputBytes: meta.byteLength,
      outputBytes,
      reductionPct,
      sha256,
      subsetCodepoints,
      outputGlyphCodepoints,
      copyrightPreserved,
    },
    outputMeta,
  };
}

/**
 * Subset a verified SIL OFL / Apache / MIT font (plus optional `--symbols-font` fallback)
 * to the exact Unicode codepoints used by a Godot project.
 */
export function runFontSubset({
  projectDir,
  fontPath,
  symbolsFontPath = null,
  licenseFile = null,
  symbolsLicenseFile = null,
  outDir = null,
  scanGlobs = DEFAULT_SCAN_GLOBS,
  ignoreGlobs = DEFAULT_IGNORE_GLOBS,
  includeAscii = true,
  extraChars = '',
  allowUnverifiedLicense = false,
  dryRun = false,
} = {}) {
  assertNoNullByte(projectDir, 'project directory');
  assertNoNullByte(fontPath, 'font path');

  const resolvedFont = path.resolve(fontPath);
  if (!fs.existsSync(resolvedFont)) {
    throw new Pilot2DError(`Font file not found: "${path.basename(fontPath)}"`, 2, 'ENOENT');
  }
  const primaryMeta = inspectOpenTypeMetadata(resolvedFont);
  const primaryLic = verifyFontLicenseGate({
    fontPath: resolvedFont,
    meta: primaryMeta,
    explicitLicenseFile: licenseFile,
    allowUnverifiedLicense,
    roleLabel: 'primary',
  });

  let resolvedSymbols = null;
  let symbolsMeta = null;
  let symbolsLic = null;
  if (symbolsFontPath) {
    assertNoNullByte(symbolsFontPath, 'symbols font path');
    resolvedSymbols = path.resolve(symbolsFontPath);
    if (!fs.existsSync(resolvedSymbols)) {
      throw new Pilot2DError(`Symbols font file not found: "${path.basename(symbolsFontPath)}"`, 2, 'ENOENT');
    }
    symbolsMeta = inspectOpenTypeMetadata(resolvedSymbols);
    symbolsLic = verifyFontLicenseGate({
      fontPath: resolvedSymbols,
      meta: symbolsMeta,
      explicitLicenseFile: symbolsLicenseFile,
      allowUnverifiedLicense,
      roleLabel: 'symbols',
    });
  }

  let resolvedOut = null;
  if (!dryRun) {
    if (!outDir) {
      throw new Pilot2DError('Missing required flag --out <dir>', 2, 'USAGE_ERROR');
    }
    resolvedOut = assertSafeOutputDir(outDir);
  } else if (outDir) {
    resolvedOut = assertSafeOutputDir(outDir);
  }

  const extracted = extractProjectCodepoints({
    projectDir,
    scanGlobs,
    ignoreGlobs,
    includeAscii,
    extraChars,
  });

  const primaryTargets = [];
  const uncoveredByPrimary = [];
  for (const cp of extracted.codepoints) {
    if (primaryMeta.hasCodepoint(cp)) {
      primaryTargets.push(cp);
    } else {
      uncoveredByPrimary.push(cp);
    }
  }

  const symbolsTargets = [];
  const uncoveredPlanned = [];
  for (const cp of uncoveredByPrimary) {
    if (symbolsMeta && symbolsMeta.hasCodepoint(cp)) {
      symbolsTargets.push(cp);
    } else {
      uncoveredPlanned.push(cp);
    }
  }

  const primaryOutName = buildSubsetOutputFilename(resolvedFont);
  const symbolsOutName = resolvedSymbols ? buildSubsetOutputFilename(resolvedSymbols) : null;
  const notes = [];

  if (dryRun) {
    const missingChars = uncoveredPlanned.map((cp) => ({
      char: String.fromCodePoint(cp),
      codepoint: formatCodepoint(cp),
    }));
    const pBuilt = buildFontEntry({
      fontPath: resolvedFont,
      meta: primaryMeta,
      licenseGate: primaryLic,
      outputFile: primaryOutName,
      subsetCodepoints: primaryTargets.length,
    });
    const sBuilt = resolvedSymbols
      ? buildFontEntry({
          fontPath: resolvedSymbols,
          meta: symbolsMeta,
          licenseGate: symbolsLic,
          outputFile: symbolsOutName,
          subsetCodepoints: symbolsTargets.length,
        })
      : null;

    if (allowUnverifiedLicense) {
      notes.push('allow-unverified-license override enabled');
    }

    const report = {
      $schema: FONT_SUBSET_REPORT_SCHEMA_URI,
      schemaVersion: 1,
      ok: true,
      dryRun: true,
      projectSlug: sanitizeSlug(projectDir),
      primaryFont: pBuilt.entry,
      symbolsFont: sBuilt ? sBuilt.entry : null,
      codepoints: {
        includeAscii: extracted.includeAscii,
        extraCharsCount: extracted.extraCharsCount,
        filesScanned: extracted.filesScanned,
        totalUnique: extracted.count,
        bmpCount: extracted.bmpCount,
        nonBmpCount: extracted.nonBmpCount,
      },
      coverage: {
        required: extracted.count,
        coveredByPrimary: primaryTargets.length,
        coveredBySymbols: symbolsTargets.length,
        coveredTotal: primaryTargets.length + symbolsTargets.length,
        missingCount: missingChars.length,
        missingChars,
      },
      licensesCopied: [],
      notes,
      errors: [],
      createdAt: new Date().toISOString(),
    };
    const v = validateFontSubsetReport(report);
    if (!v.ok) {
      throw new Pilot2DError(
        `Internal font subset report schema failure: ${v.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
        2,
        'INTERNAL_ERROR',
      );
    }
    return { ok: true, exitCode: 0, dryRun: true, report };
  }

  const pyftsubsetBin = getPyftsubsetPath();
  if (!fs.existsSync(pyftsubsetBin)) {
    throw new Pilot2DError(
      'FONTTOOLS_NOT_INSTALLED: pyftsubset not found in ~/.cache/pilot2d/font-venv. Run "pilot2d font setup" first.',
      2,
      'FONTTOOLS_NOT_INSTALLED',
    );
  }

  ensureDir(resolvedOut);
  const licensesCopied = [];

  const primarySubsetBuf = invokePyftsubset({
    pyftsubsetBin,
    inputFont: resolvedFont,
    outputFile: primaryOutName,
    codepoints: primaryTargets.length > 0 ? primaryTargets : [0x20],
  });
  writeFileContained(resolvedOut, primaryOutName, primarySubsetBuf);

  if (primaryLic.resolvedLicPath) {
    const licBytes = fs.readFileSync(primaryLic.resolvedLicPath);
    writeFileContained(resolvedOut, 'OFL.txt', licBytes);
    licensesCopied.push('OFL.txt');
  }

  const pBuilt = buildFontEntry({
    fontPath: resolvedFont,
    meta: primaryMeta,
    licenseGate: primaryLic,
    outputFile: primaryOutName,
    outputBuf: primarySubsetBuf,
    subsetCodepoints: primaryTargets.length,
  });

  let sBuilt = null;
  if (resolvedSymbols && symbolsTargets.length > 0) {
    const symbolsSubsetBuf = invokePyftsubset({
      pyftsubsetBin,
      inputFont: resolvedSymbols,
      outputFile: symbolsOutName,
      codepoints: symbolsTargets,
    });
    writeFileContained(resolvedOut, symbolsOutName, symbolsSubsetBuf);
    if (symbolsLic.resolvedLicPath) {
      const symLicBytes = fs.readFileSync(symbolsLic.resolvedLicPath);
      writeFileContained(resolvedOut, 'OFL-symbols.txt', symLicBytes);
      licensesCopied.push('OFL-symbols.txt');
    }
    sBuilt = buildFontEntry({
      fontPath: resolvedSymbols,
      meta: symbolsMeta,
      licenseGate: symbolsLic,
      outputFile: symbolsOutName,
      outputBuf: symbolsSubsetBuf,
      subsetCodepoints: symbolsTargets.length,
    });
  } else if (resolvedSymbols) {
    notes.push('symbolsFont provided but all required codepoints were already covered by primaryFont');
    sBuilt = buildFontEntry({
      fontPath: resolvedSymbols,
      meta: symbolsMeta,
      licenseGate: symbolsLic,
      outputFile: null,
      outputBuf: null,
      subsetCodepoints: 0,
    });
  }

  // Exact post-subset cmap verification against EVERY required project codepoint
  let coveredByPrimary = 0;
  let coveredBySymbols = 0;
  const missingChars = [];
  for (const cp of extracted.codepoints) {
    if (pBuilt.outputMeta?.hasCodepoint(cp)) {
      coveredByPrimary += 1;
    } else if (sBuilt?.outputMeta?.hasCodepoint(cp)) {
      coveredBySymbols += 1;
    } else {
      missingChars.push({
        char: String.fromCodePoint(cp),
        codepoint: formatCodepoint(cp),
      });
    }
  }

  if (allowUnverifiedLicense) {
    notes.push('allow-unverified-license override enabled');
  }
  const errors = missingChars.length > 0
    ? [`Subset output is missing ${missingChars.length} required Unicode codepoint(s)`]
    : [];

  const ok = missingChars.length === 0;
  const report = {
    $schema: FONT_SUBSET_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    ok,
    dryRun: false,
    projectSlug: sanitizeSlug(projectDir),
    primaryFont: pBuilt.entry,
    symbolsFont: sBuilt ? sBuilt.entry : null,
    codepoints: {
      includeAscii: extracted.includeAscii,
      extraCharsCount: extracted.extraCharsCount,
      filesScanned: extracted.filesScanned,
      totalUnique: extracted.count,
      bmpCount: extracted.bmpCount,
      nonBmpCount: extracted.nonBmpCount,
    },
    coverage: {
      required: extracted.count,
      coveredByPrimary,
      coveredBySymbols,
      coveredTotal: coveredByPrimary + coveredBySymbols,
      missingCount: missingChars.length,
      missingChars,
    },
    licensesCopied,
    notes,
    errors,
    createdAt: new Date().toISOString(),
  };

  const v = validateFontSubsetReport(report);
  if (!v.ok) {
    throw new Pilot2DError(
      `Internal font subset report schema failure: ${v.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'INTERNAL_ERROR',
    );
  }

  writeFileContained(resolvedOut, 'font-subset-report.json', JSON.stringify(report, null, 2) + '\n', 'utf8');

  return {
    ok,
    exitCode: ok ? 0 : 1,
    dryRun: false,
    report,
  };
}

export { FONT_SUBSET_REPORT_SCHEMA_URI };
