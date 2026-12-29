import { containsHostPath } from './export.mjs';
import {
  checkNoPollution,
  checkNumberRange,
  checkUnknownKeys,
  createErrorCollector,
  isNonEmptyString,
  isPlainObject,
  isSafeRelativePath,
  isSha256Hex,
  joinPointer,
} from './validator.mjs';

export const FONT_SUBSET_REPORT_SCHEMA_URI = 'pilot2d://schemas/font-subset-report/v1';

const REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'ok',
  'dryRun',
  'projectSlug',
  'primaryFont',
  'symbolsFont',
  'codepoints',
  'coverage',
  'licensesCopied',
  'notes',
  'errors',
  'createdAt',
]);

const FONT_ENTRY_KEYS = new Set([
  'sourceName',
  'outputFile',
  'format',
  'family',
  'manufacturer',
  'copyright',
  'license',
  'licenseUrl',
  'licenseVerified',
  'licenseSource',
  'inputBytes',
  'outputBytes',
  'reductionPct',
  'sha256',
  'subsetCodepoints',
  'outputGlyphCodepoints',
  'copyrightPreserved',
]);

const CODEPOINTS_KEYS = new Set([
  'includeAscii',
  'extraCharsCount',
  'filesScanned',
  'totalUnique',
  'bmpCount',
  'nonBmpCount',
]);

const COVERAGE_KEYS = new Set([
  'required',
  'coveredByPrimary',
  'coveredBySymbols',
  'coveredTotal',
  'missingCount',
  'missingChars',
]);

const MISSING_CHAR_KEYS = new Set(['char', 'codepoint']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const CODEPOINT_RE = /^U\+[0-9A-F]{4,6}$/;
const ALLOWED_FORMATS = new Set(['ttf', 'otf', 'ttc']);

function checkVersionHeader(data, expectedSchemaUri, c) {
  const hasVersion = data.schemaVersion !== undefined;
  const hasSchema = data.$schema !== undefined;
  if (!hasVersion && !hasSchema) {
    c.add('/schemaVersion', `Required schemaVersion: 1 or $schema: "${expectedSchemaUri}"`);
    return;
  }
  if (hasVersion && data.schemaVersion !== 1) {
    c.add('/schemaVersion', 'Must be 1');
  }
  if (hasSchema && data.$schema !== expectedSchemaUri) {
    c.add('/$schema', `Expected "${expectedSchemaUri}"`);
  }
}

function checkFontEntry(entry, pointer, c, dryRun) {
  if (!isPlainObject(entry)) {
    c.add(pointer, 'Expected object');
    return;
  }
  checkUnknownKeys(entry, FONT_ENTRY_KEYS, pointer, c);

  if (!isNonEmptyString(entry.sourceName) || containsHostPath(entry.sourceName)) {
    c.add(joinPointer(pointer, 'sourceName'), 'Required basename string with zero host paths');
  }
  if (entry.outputFile !== null && entry.outputFile !== undefined) {
    if (!isSafeRelativePath(entry.outputFile) || containsHostPath(entry.outputFile)) {
      c.add(joinPointer(pointer, 'outputFile'), 'Expected safe relative path with zero host paths');
    }
  }
  if (!ALLOWED_FORMATS.has(entry.format)) {
    c.add(joinPointer(pointer, 'format'), 'Expected "ttf", "otf", or "ttc"');
  }
  for (const field of ['family', 'manufacturer', 'copyright', 'license', 'licenseUrl', 'licenseSource']) {
    const val = entry[field];
    if (val !== null && val !== undefined) {
      if (typeof val !== 'string' || containsHostPath(val)) {
        c.add(joinPointer(pointer, field), 'Expected string or null without host paths');
      }
    }
  }
  if (typeof entry.licenseVerified !== 'boolean') {
    c.add(joinPointer(pointer, 'licenseVerified'), 'Expected boolean');
  }
  checkNumberRange(entry.inputBytes, joinPointer(pointer, 'inputBytes'), c, { min: 0, integer: true });
  if (entry.outputBytes !== null && entry.outputBytes !== undefined) {
    checkNumberRange(entry.outputBytes, joinPointer(pointer, 'outputBytes'), c, { min: 0, integer: true });
  }
  if (entry.reductionPct !== null && entry.reductionPct !== undefined) {
    checkNumberRange(entry.reductionPct, joinPointer(pointer, 'reductionPct'), c, { min: -1000, max: 100 });
  }
  if (!dryRun && entry.sha256 !== null && entry.sha256 !== undefined && !isSha256Hex(entry.sha256)) {
    c.add(joinPointer(pointer, 'sha256'), 'Expected 64-character hex SHA-256 digest');
  }
  checkNumberRange(entry.subsetCodepoints, joinPointer(pointer, 'subsetCodepoints'), c, {
    min: 0,
    integer: true,
  });
  if (entry.outputGlyphCodepoints !== null && entry.outputGlyphCodepoints !== undefined) {
    checkNumberRange(entry.outputGlyphCodepoints, joinPointer(pointer, 'outputGlyphCodepoints'), c, {
      min: 0,
      integer: true,
    });
  }
  if (entry.copyrightPreserved !== null && entry.copyrightPreserved !== undefined && typeof entry.copyrightPreserved !== 'boolean') {
    c.add(joinPointer(pointer, 'copyrightPreserved'), 'Expected boolean or null');
  }
}

export function validateFontSubsetReport(data) {
  const c = createErrorCollector();
  if (!checkNoPollution(data, c)) return c.result();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected object');
    return c.result();
  }

  checkUnknownKeys(data, REPORT_TOP_KEYS, '', c);
  checkVersionHeader(data, FONT_SUBSET_REPORT_SCHEMA_URI, c);

  if (typeof data.ok !== 'boolean') {
    c.add('/ok', 'Expected boolean');
  }
  if (typeof data.dryRun !== 'boolean') {
    c.add('/dryRun', 'Expected boolean');
  }
  if (!isNonEmptyString(data.projectSlug) || data.projectSlug.length > 128) {
    c.add('/projectSlug', 'Required non-empty string (<= 128 chars)');
  }
  if (data.createdAt !== undefined && (typeof data.createdAt !== 'string' || !ISO_DATE_RE.test(data.createdAt))) {
    c.add('/createdAt', 'Expected ISO-8601 UTC timestamp');
  }

  checkFontEntry(data.primaryFont, '/primaryFont', c, Boolean(data.dryRun));
  if (data.symbolsFont !== null && data.symbolsFont !== undefined) {
    checkFontEntry(data.symbolsFont, '/symbolsFont', c, Boolean(data.dryRun));
  }

  if (!isPlainObject(data.codepoints)) {
    c.add('/codepoints', 'Required object');
  } else {
    checkUnknownKeys(data.codepoints, CODEPOINTS_KEYS, '/codepoints', c);
    if (typeof data.codepoints.includeAscii !== 'boolean') {
      c.add('/codepoints/includeAscii', 'Expected boolean');
    }
    checkNumberRange(data.codepoints.extraCharsCount, '/codepoints/extraCharsCount', c, { min: 0, integer: true });
    checkNumberRange(data.codepoints.filesScanned, '/codepoints/filesScanned', c, { min: 0, integer: true });
    checkNumberRange(data.codepoints.totalUnique, '/codepoints/totalUnique', c, { min: 0, integer: true });
    checkNumberRange(data.codepoints.bmpCount, '/codepoints/bmpCount', c, { min: 0, integer: true });
    checkNumberRange(data.codepoints.nonBmpCount, '/codepoints/nonBmpCount', c, { min: 0, integer: true });
  }

  if (!isPlainObject(data.coverage)) {
    c.add('/coverage', 'Required object');
  } else {
    checkUnknownKeys(data.coverage, COVERAGE_KEYS, '/coverage', c);
    checkNumberRange(data.coverage.required, '/coverage/required', c, { min: 0, integer: true });
    checkNumberRange(data.coverage.coveredByPrimary, '/coverage/coveredByPrimary', c, { min: 0, integer: true });
    checkNumberRange(data.coverage.coveredBySymbols, '/coverage/coveredBySymbols', c, { min: 0, integer: true });
    checkNumberRange(data.coverage.coveredTotal, '/coverage/coveredTotal', c, { min: 0, integer: true });
    const missOk = checkNumberRange(data.coverage.missingCount, '/coverage/missingCount', c, { min: 0, integer: true });

    if (!Array.isArray(data.coverage.missingChars)) {
      c.add('/coverage/missingChars', 'Required array');
    } else {
      if (missOk && data.coverage.missingCount !== data.coverage.missingChars.length) {
        c.add('/coverage/missingCount', `Must equal missingChars.length (${data.coverage.missingChars.length})`);
      }
      if (data.ok === true && !data.dryRun && data.coverage.missingChars.length > 0) {
        c.add('/ok', 'ok cannot be true when missingChars is non-empty');
      }
      data.coverage.missingChars.forEach((mc, idx) => {
        const ptr = joinPointer('/coverage/missingChars', idx);
        if (!isPlainObject(mc)) {
          c.add(ptr, 'Expected object');
          return;
        }
        checkUnknownKeys(mc, MISSING_CHAR_KEYS, ptr, c);
        if (typeof mc.char !== 'string' || mc.char.length === 0) {
          c.add(joinPointer(ptr, 'char'), 'Required non-empty string');
        }
        if (typeof mc.codepoint !== 'string' || !CODEPOINT_RE.test(mc.codepoint)) {
          c.add(joinPointer(ptr, 'codepoint'), 'Expected codepoint like U+4E2D');
        }
      });
    }
  }

  if (!Array.isArray(data.licensesCopied)) {
    c.add('/licensesCopied', 'Required array');
  } else {
    data.licensesCopied.forEach((lic, idx) => {
      if (!isSafeRelativePath(lic) || containsHostPath(lic)) {
        c.add(joinPointer('/licensesCopied', idx), 'Expected safe relative filename without host paths');
      }
    });
  }

  for (const field of ['notes', 'errors']) {
    if (!Array.isArray(data[field])) {
      c.add(`/${field}`, 'Required array');
    } else {
      data[field].forEach((s, idx) => {
        if (typeof s !== 'string' || containsHostPath(s)) {
          c.add(joinPointer(`/${field}`, idx), 'Expected string without host paths');
        }
      });
    }
  }

  return c.result();
}
