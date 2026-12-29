import {
  createErrorCollector,
  isPlainObject,
  isNonEmptyString,
  isHexColor,
  isFiniteNumber,
  checkNoPollution,
  checkUnknownKeys,
  checkNumberRange,
  joinPointer,
} from './validator.mjs';

export const ART_BIBLE_SCHEMA = 'pilot2d://schemas/art-bible/v1';

const COLOR_MODES = new Set(['monochrome-accent', 'harmonize', 'quantize']);
const NORMAL_CONVENTIONS = new Set(['opengl', 'directx']);
const TOP_KEYS = new Set([
  '$schema',
  'project',
  'style',
  'resolution',
  'colorMode',
  'baseTones',
  'accents',
  'paletteGate',
  'valueHierarchy',
  'normalMapDefaults',
]);
const BASE_TONE_KEYS = new Set(['dark', 'midDark', 'midLight', 'light']);
const ACCENT_KEYS = new Set([
  'id',
  'hex',
  'secondaryHex',
  'hueRangeDeg',
  'role',
  'maxFrameCoveragePct',
]);
const PALETTE_GATE_KEYS = new Set([
  'maxDeltaE',
  'minCompliantPixelRatio',
  'forbiddenUnauthorizedChromaMaxPct',
]);
const VALUE_HIERARCHY_KEYS = new Set([
  'backgroundLumaRange',
  'interactiveRoiMinContrastRatio',
  'uiTextMinContrastRatio',
]);
const NORMAL_KEYS = new Set(['convention', 'sdfBevelPx', 'microReliefWeight']);

export function validateArtBible(data) {
  const c = createErrorCollector();
  if (!checkNoPollution(data, c)) return c.result();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected object');
    return c.result();
  }

  checkUnknownKeys(data, TOP_KEYS, '', c);

  if (data.$schema !== undefined && data.$schema !== ART_BIBLE_SCHEMA) {
    c.add('/$schema', `Expected "${ART_BIBLE_SCHEMA}"`);
  }
  if (!isNonEmptyString(data.project)) {
    c.add('/project', 'Required non-empty string');
  }
  if (!isNonEmptyString(data.style)) {
    c.add('/style', 'Required non-empty string');
  }

  // resolution
  if (!isPlainObject(data.resolution)) {
    c.add('/resolution', 'Required object with width and height');
  } else {
    checkUnknownKeys(data.resolution, new Set(['width', 'height']), '/resolution', c);
    checkNumberRange(data.resolution.width, '/resolution/width', c, {
      min: 1,
      max: 16384,
      integer: true,
    });
    checkNumberRange(data.resolution.height, '/resolution/height', c, {
      min: 1,
      max: 16384,
      integer: true,
    });
  }

  // colorMode
  if (!COLOR_MODES.has(data.colorMode)) {
    c.add('/colorMode', `Expected one of: ${[...COLOR_MODES].join(', ')}`);
  }

  // baseTones: object ({dark, midDark, midLight, light}) or ordered hex array (>= 2)
  if (Array.isArray(data.baseTones)) {
    if (data.baseTones.length < 2) {
      c.add('/baseTones', 'Expected at least 2 hex tone stops');
    }
    data.baseTones.forEach((hex, idx) => {
      if (!isHexColor(hex)) {
        c.add(joinPointer('/baseTones', idx), 'Expected #RRGGBB hex color');
      }
    });
  } else if (isPlainObject(data.baseTones)) {
    checkUnknownKeys(data.baseTones, BASE_TONE_KEYS, '/baseTones', c);
    const keys = Object.keys(data.baseTones);
    if (keys.length < 2) {
      c.add('/baseTones', 'Expected at least 2 base tone hex colors');
    }
    for (const requiredKey of ['dark', 'light']) {
      if (!(requiredKey in data.baseTones)) {
        c.add(joinPointer('/baseTones', requiredKey), 'Required base tone color');
      }
    }
    for (const [key, val] of Object.entries(data.baseTones)) {
      if (!isHexColor(val)) {
        c.add(joinPointer('/baseTones', key), 'Expected #RRGGBB hex color');
      }
    }
  } else {
    c.add('/baseTones', 'Required object or array of #RRGGBB hex colors');
  }

  // accents[]
  if (!Array.isArray(data.accents)) {
    c.add('/accents', 'Required array of accent definitions');
  } else {
    const seenIds = new Set();
    data.accents.forEach((accent, idx) => {
      const ptr = joinPointer('/accents', idx);
      if (!isPlainObject(accent)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(accent, ACCENT_KEYS, ptr, c);
      if (!isNonEmptyString(accent.id)) {
        c.add(joinPointer(ptr, 'id'), 'Required non-empty string');
      } else if (seenIds.has(accent.id)) {
        c.add(joinPointer(ptr, 'id'), `Duplicate accent id "${accent.id}"`);
      } else {
        seenIds.add(accent.id);
      }
      if (!isHexColor(accent.hex)) {
        c.add(joinPointer(ptr, 'hex'), 'Required #RRGGBB hex color');
      }
      if (accent.secondaryHex !== undefined && !isHexColor(accent.secondaryHex)) {
        c.add(joinPointer(ptr, 'secondaryHex'), 'Expected #RRGGBB hex color');
      }
      if (!Array.isArray(accent.hueRangeDeg) || accent.hueRangeDeg.length !== 2) {
        c.add(joinPointer(ptr, 'hueRangeDeg'), 'Required [minDeg, maxDeg] tuple in [0, 360]');
      } else {
        checkNumberRange(accent.hueRangeDeg[0], joinPointer(joinPointer(ptr, 'hueRangeDeg'), 0), c, {
          min: 0,
          max: 360,
        });
        checkNumberRange(accent.hueRangeDeg[1], joinPointer(joinPointer(ptr, 'hueRangeDeg'), 1), c, {
          min: 0,
          max: 360,
        });
      }
      if (accent.role !== undefined && !isNonEmptyString(accent.role)) {
        c.add(joinPointer(ptr, 'role'), 'Expected non-empty string');
      }
      if (accent.maxFrameCoveragePct !== undefined) {
        checkNumberRange(accent.maxFrameCoveragePct, joinPointer(ptr, 'maxFrameCoveragePct'), c, {
          min: 0,
          max: 100,
        });
      }
    });
  }

  // paletteGate
  if (!isPlainObject(data.paletteGate)) {
    c.add('/paletteGate', 'Required object');
  } else {
    checkUnknownKeys(data.paletteGate, PALETTE_GATE_KEYS, '/paletteGate', c);
    checkNumberRange(data.paletteGate.maxDeltaE, '/paletteGate/maxDeltaE', c, {
      min: 0,
      max: 200,
    });
    checkNumberRange(
      data.paletteGate.minCompliantPixelRatio,
      '/paletteGate/minCompliantPixelRatio',
      c,
      { min: 0, max: 1 },
    );
    checkNumberRange(
      data.paletteGate.forbiddenUnauthorizedChromaMaxPct,
      '/paletteGate/forbiddenUnauthorizedChromaMaxPct',
      c,
      { min: 0, max: 100 },
    );
  }

  // valueHierarchy
  if (!isPlainObject(data.valueHierarchy)) {
    c.add('/valueHierarchy', 'Required object');
  } else {
    checkUnknownKeys(data.valueHierarchy, VALUE_HIERARCHY_KEYS, '/valueHierarchy', c);
    if (
      !Array.isArray(data.valueHierarchy.backgroundLumaRange) ||
      data.valueHierarchy.backgroundLumaRange.length !== 2
    ) {
      c.add('/valueHierarchy/backgroundLumaRange', 'Required [min, max] tuple in [0, 1]');
    } else {
      const [lo, hi] = data.valueHierarchy.backgroundLumaRange;
      checkNumberRange(lo, '/valueHierarchy/backgroundLumaRange/0', c, { min: 0, max: 1 });
      checkNumberRange(hi, '/valueHierarchy/backgroundLumaRange/1', c, { min: 0, max: 1 });
      if (isFiniteNumber(lo) && isFiniteNumber(hi) && lo > hi) {
        c.add('/valueHierarchy/backgroundLumaRange', 'min must be <= max');
      }
    }
    checkNumberRange(
      data.valueHierarchy.interactiveRoiMinContrastRatio,
      '/valueHierarchy/interactiveRoiMinContrastRatio',
      c,
      { min: 1, max: 21 },
    );
    checkNumberRange(
      data.valueHierarchy.uiTextMinContrastRatio,
      '/valueHierarchy/uiTextMinContrastRatio',
      c,
      { min: 1, max: 21 },
    );
  }

  // normalMapDefaults
  if (!isPlainObject(data.normalMapDefaults)) {
    c.add('/normalMapDefaults', 'Required object');
  } else {
    checkUnknownKeys(data.normalMapDefaults, NORMAL_KEYS, '/normalMapDefaults', c);
    if (!NORMAL_CONVENTIONS.has(data.normalMapDefaults.convention)) {
      c.add('/normalMapDefaults/convention', 'Expected "opengl" or "directx"');
    }
    checkNumberRange(data.normalMapDefaults.sdfBevelPx, '/normalMapDefaults/sdfBevelPx', c, {
      min: 0,
      max: 128,
    });
    checkNumberRange(
      data.normalMapDefaults.microReliefWeight,
      '/normalMapDefaults/microReliefWeight',
      c,
      { min: 0, max: 1 },
    );
  }

  return c.result();
}

/**
 * Helper returning ordered array of hex colors from baseTones.
 */
export function getBaseToneHexList(artBible) {
  if (Array.isArray(artBible.baseTones)) return [...artBible.baseTones];
  return Object.values(artBible.baseTones);
}
