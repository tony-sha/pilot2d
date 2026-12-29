import { containsHostPath } from './export.mjs';
import {
  checkNoPollution,
  checkNumberRange,
  checkUnknownKeys,
  createErrorCollector,
  isFiniteNumber,
  isNonEmptyString,
  isPlainObject,
  joinPointer,
} from './validator.mjs';

export const WEB_SMOKE_ACTIONS_SCHEMA_URI = 'pilot2d://schemas/web-smoke-actions/v1';

export const ALLOWED_ACTION_TYPES = Object.freeze([
  'click',
  'keypress',
  'keydown',
  'keyup',
  'waitMs',
  'screenshot',
  'assertDiff',
]);
export const ALLOWED_COORD_MODES = Object.freeze(['normalized', 'pixel']);
export const ALLOWED_MOUSE_BUTTONS = Object.freeze(['left', 'right', 'middle']);
export const ALLOWED_CLICK_TARGETS = Object.freeze(['canvas', 'viewport']);
export const SCREENSHOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const INITIAL_BASELINE_NAME = '__initial__';

export const DEFAULT_WAIT_AFTER_ACTION_MS = 80;
export const DEFAULT_MAX_TOTAL_ACTION_MS = 45_000;
export const MAX_ACTION_STEPS = 64;
export const MAX_PIXEL_COORD = 4096;

const ACTION_TYPE_SET = new Set(ALLOWED_ACTION_TYPES);
const COORD_MODE_SET = new Set(ALLOWED_COORD_MODES);
const BUTTON_SET = new Set(ALLOWED_MOUSE_BUTTONS);
const TARGET_SET = new Set(ALLOWED_CLICK_TARGETS);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'defaultWaitAfterActionMs',
  'maxTotalActionMs',
  'steps',
]);

const CLICK_KEYS = new Set(['type', 'x', 'y', 'coordMode', 'button', 'clickCount', 'holdMs', 'target']);
const KEYPRESS_KEYS = new Set(['type', 'key', 'holdMs']);
const KEY_ONLY_KEYS = new Set(['type', 'key']);
const WAIT_KEYS = new Set(['type', 'ms']);
const SCREENSHOT_KEYS = new Set(['type', 'name', 'assertDiffFrom', 'minDiffRatio', 'maxDiffRatio', 'roi']);
const ASSERT_DIFF_KEYS = new Set(['type', 'from', 'to', 'minDiffRatio', 'maxDiffRatio', 'roi']);
const ROI_KEYS = new Set(['x', 'y', 'w', 'h', 'coordMode']);

function isValidKeyName(value) {
  if (typeof value !== 'string') return false;
  if (value.length < 1 || value.length > 32) return false;
  if (CONTROL_CHAR_RE.test(value)) return false;
  if (value !== ' ' && value.trim().length === 0) return false;
  if (containsHostPath(value)) return false;
  return true;
}

/**
 * Validate an ROI object `{ x, y, w, h, coordMode? }` used by screenshot and assertDiff.
 */
export function validateActionRoi(roi, pointer, c) {
  if (!isPlainObject(roi)) {
    c.add(pointer, 'Expected ROI object { x, y, w, h, coordMode? }');
    return;
  }
  checkUnknownKeys(roi, ROI_KEYS, pointer, c);
  const coordMode = roi.coordMode ?? 'normalized';
  if (!COORD_MODE_SET.has(coordMode)) {
    c.add(joinPointer(pointer, 'coordMode'), `Expected one of: ${ALLOWED_COORD_MODES.join(', ')}`);
    return;
  }
  if (coordMode === 'normalized') {
    const xOk = checkNumberRange(roi.x, joinPointer(pointer, 'x'), c, { min: 0, max: 1 });
    const yOk = checkNumberRange(roi.y, joinPointer(pointer, 'y'), c, { min: 0, max: 1 });
    const wOk = checkNumberRange(roi.w, joinPointer(pointer, 'w'), c, { min: 0, max: 1 });
    const hOk = checkNumberRange(roi.h, joinPointer(pointer, 'h'), c, { min: 0, max: 1 });
    if (wOk && roi.w <= 0) c.add(joinPointer(pointer, 'w'), 'Must be > 0');
    if (hOk && roi.h <= 0) c.add(joinPointer(pointer, 'h'), 'Must be > 0');
    if (xOk && wOk && roi.x + roi.w > 1 + 1e-9) {
      c.add(pointer, 'ROI x + w must be <= 1 in normalized coordMode');
    }
    if (yOk && hOk && roi.y + roi.h > 1 + 1e-9) {
      c.add(pointer, 'ROI y + h must be <= 1 in normalized coordMode');
    }
  } else {
    checkNumberRange(roi.x, joinPointer(pointer, 'x'), c, { min: 0, max: MAX_PIXEL_COORD });
    checkNumberRange(roi.y, joinPointer(pointer, 'y'), c, { min: 0, max: MAX_PIXEL_COORD });
    const wOk = checkNumberRange(roi.w, joinPointer(pointer, 'w'), c, { min: 0, max: MAX_PIXEL_COORD });
    const hOk = checkNumberRange(roi.h, joinPointer(pointer, 'h'), c, { min: 0, max: MAX_PIXEL_COORD });
    if (wOk && roi.w <= 0) c.add(joinPointer(pointer, 'w'), 'Must be > 0');
    if (hOk && roi.h <= 0) c.add(joinPointer(pointer, 'h'), 'Must be > 0');
  }
}

function validateDiffThresholds(step, sPtr, c, { requireAtLeastOne }) {
  const hasMin = step.minDiffRatio !== undefined;
  const hasMax = step.maxDiffRatio !== undefined;
  if (requireAtLeastOne && !hasMin && !hasMax) {
    c.add(sPtr, 'At least one of minDiffRatio or maxDiffRatio is required');
  }
  let minOk = false;
  let maxOk = false;
  if (hasMin) {
    minOk = checkNumberRange(step.minDiffRatio, joinPointer(sPtr, 'minDiffRatio'), c, { min: 0, max: 1 });
    if (minOk && step.minDiffRatio <= 0) {
      c.add(joinPointer(sPtr, 'minDiffRatio'), 'Must be > 0 (range (0, 1])');
      minOk = false;
    }
  }
  if (hasMax) {
    maxOk = checkNumberRange(step.maxDiffRatio, joinPointer(sPtr, 'maxDiffRatio'), c, { min: 0, max: 1 });
  }
  if (minOk && maxOk && step.minDiffRatio > step.maxDiffRatio) {
    c.add(sPtr, 'minDiffRatio must be <= maxDiffRatio');
  }
  if (step.roi !== undefined) {
    validateActionRoi(step.roi, joinPointer(sPtr, 'roi'), c);
  }
}

function isValidScreenshotName(name) {
  return (
    typeof name === 'string' &&
    SCREENSHOT_NAME_RE.test(name) &&
    !name.includes('..') &&
    name !== INITIAL_BASELINE_NAME &&
    !containsHostPath(name)
  );
}

/**
 * Validate a `pilot2d://schemas/web-smoke-actions/v1` document.
 * Strictly rejects prototype pollution, unknown keys, invalid ranges, duplicate screenshot
 * names, and forward/undefined screenshot references.
 */
export function validateWebSmokeActions(data) {
  const c = createErrorCollector();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected a JSON object');
    return c.result();
  }
  if (!checkNoPollution(data, c)) {
    return c.result();
  }
  checkUnknownKeys(data, TOP_KEYS, '', c);

  if (data.$schema !== undefined && data.$schema !== WEB_SMOKE_ACTIONS_SCHEMA_URI) {
    c.add('/$schema', `Expected "${WEB_SMOKE_ACTIONS_SCHEMA_URI}"`);
  }
  if (data.schemaVersion !== undefined && data.schemaVersion !== 1) {
    c.add('/schemaVersion', 'Expected integer 1');
  }
  if (data.defaultWaitAfterActionMs !== undefined) {
    checkNumberRange(data.defaultWaitAfterActionMs, '/defaultWaitAfterActionMs', c, { min: 0, max: 5000 });
  }
  if (data.maxTotalActionMs !== undefined) {
    checkNumberRange(data.maxTotalActionMs, '/maxTotalActionMs', c, { min: 500, max: 120_000 });
  }

  if (!Array.isArray(data.steps)) {
    c.add('/steps', 'Expected an array of action steps');
    return c.result();
  }
  if (data.steps.length < 1 || data.steps.length > MAX_ACTION_STEPS) {
    c.add('/steps', `Expected between 1 and ${MAX_ACTION_STEPS} steps`);
  }

  const seenScreenshots = new Set();

  data.steps.forEach((step, idx) => {
    const sPtr = joinPointer('/steps', idx);
    if (!isPlainObject(step)) {
      c.add(sPtr, 'Expected an action step object');
      return;
    }
    if (!isNonEmptyString(step.type) || !ACTION_TYPE_SET.has(step.type)) {
      c.add(joinPointer(sPtr, 'type'), `Expected one of: ${ALLOWED_ACTION_TYPES.join(', ')}`);
      return;
    }

    switch (step.type) {
      case 'click': {
        checkUnknownKeys(step, CLICK_KEYS, sPtr, c);
        const coordMode = step.coordMode ?? 'normalized';
        if (!COORD_MODE_SET.has(coordMode)) {
          c.add(joinPointer(sPtr, 'coordMode'), `Expected one of: ${ALLOWED_COORD_MODES.join(', ')}`);
        } else if (coordMode === 'normalized') {
          checkNumberRange(step.x, joinPointer(sPtr, 'x'), c, { min: 0, max: 1 });
          checkNumberRange(step.y, joinPointer(sPtr, 'y'), c, { min: 0, max: 1 });
        } else {
          checkNumberRange(step.x, joinPointer(sPtr, 'x'), c, { min: 0, max: MAX_PIXEL_COORD });
          checkNumberRange(step.y, joinPointer(sPtr, 'y'), c, { min: 0, max: MAX_PIXEL_COORD });
        }
        if (step.button !== undefined && !BUTTON_SET.has(step.button)) {
          c.add(joinPointer(sPtr, 'button'), `Expected one of: ${ALLOWED_MOUSE_BUTTONS.join(', ')}`);
        }
        if (step.clickCount !== undefined) {
          checkNumberRange(step.clickCount, joinPointer(sPtr, 'clickCount'), c, { min: 1, max: 3, integer: true });
        }
        if (step.holdMs !== undefined) {
          checkNumberRange(step.holdMs, joinPointer(sPtr, 'holdMs'), c, { min: 0, max: 2000 });
        }
        if (step.target !== undefined && !TARGET_SET.has(step.target)) {
          c.add(joinPointer(sPtr, 'target'), `Expected one of: ${ALLOWED_CLICK_TARGETS.join(', ')}`);
        }
        break;
      }
      case 'keypress': {
        checkUnknownKeys(step, KEYPRESS_KEYS, sPtr, c);
        if (!isValidKeyName(step.key)) {
          c.add(joinPointer(sPtr, 'key'), 'Expected non-empty key string (1..32 chars, no control chars)');
        }
        if (step.holdMs !== undefined) {
          checkNumberRange(step.holdMs, joinPointer(sPtr, 'holdMs'), c, { min: 10, max: 5000 });
        }
        break;
      }
      case 'keydown':
      case 'keyup': {
        checkUnknownKeys(step, KEY_ONLY_KEYS, sPtr, c);
        if (!isValidKeyName(step.key)) {
          c.add(joinPointer(sPtr, 'key'), 'Expected non-empty key string (1..32 chars, no control chars)');
        }
        break;
      }
      case 'waitMs': {
        checkUnknownKeys(step, WAIT_KEYS, sPtr, c);
        if (!isFiniteNumber(step.ms)) {
          c.add(joinPointer(sPtr, 'ms'), 'Expected a finite number');
        } else {
          checkNumberRange(step.ms, joinPointer(sPtr, 'ms'), c, { min: 0, max: 15_000 });
        }
        break;
      }
      case 'screenshot': {
        checkUnknownKeys(step, SCREENSHOT_KEYS, sPtr, c);
        const validName = isValidScreenshotName(step.name);
        if (!validName) {
          c.add(
            joinPointer(sPtr, 'name'),
            'Expected screenshot name matching /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/ without ".."',
          );
        } else if (seenScreenshots.has(step.name)) {
          c.add(joinPointer(sPtr, 'name'), `Duplicate screenshot name "${step.name}"`);
        }

        const hasAssertFrom = step.assertDiffFrom !== undefined;
        const hasThreshold = step.minDiffRatio !== undefined || step.maxDiffRatio !== undefined;
        const hasRoi = step.roi !== undefined;
        if (hasAssertFrom) {
          if (typeof step.assertDiffFrom !== 'string' || (step.assertDiffFrom !== INITIAL_BASELINE_NAME && !seenScreenshots.has(step.assertDiffFrom))) {
            c.add(
              joinPointer(sPtr, 'assertDiffFrom'),
              `Reference "${String(step.assertDiffFrom)}" must be "${INITIAL_BASELINE_NAME}" or a previously captured screenshot`,
            );
          }
          validateDiffThresholds(step, sPtr, c, { requireAtLeastOne: true });
        } else if (hasThreshold || hasRoi) {
          c.add(joinPointer(sPtr, 'assertDiffFrom'), 'assertDiffFrom is required when minDiffRatio, maxDiffRatio, or roi is set');
          validateDiffThresholds(step, sPtr, c, { requireAtLeastOne: false });
        }

        if (validName && !seenScreenshots.has(step.name)) {
          seenScreenshots.add(step.name);
        }
        break;
      }
      case 'assertDiff': {
        checkUnknownKeys(step, ASSERT_DIFF_KEYS, sPtr, c);
        if (typeof step.from !== 'string' || (step.from !== INITIAL_BASELINE_NAME && !seenScreenshots.has(step.from))) {
          c.add(
            joinPointer(sPtr, 'from'),
            `Reference "${String(step.from)}" must be "${INITIAL_BASELINE_NAME}" or a previously captured screenshot`,
          );
        }
        if (typeof step.to !== 'string' || !seenScreenshots.has(step.to)) {
          c.add(
            joinPointer(sPtr, 'to'),
            `Reference "${String(step.to)}" must be a previously captured screenshot`,
          );
        }
        validateDiffThresholds(step, sPtr, c, { requireAtLeastOne: true });
        break;
      }
      default:
        break;
    }
  });

  return c.result();
}
