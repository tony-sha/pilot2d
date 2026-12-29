import {
  createErrorCollector,
  isPlainObject,
  isNonEmptyString,
  checkNoPollution,
  checkUnknownKeys,
  checkNumberRange,
  joinPointer,
} from './validator.mjs';

export const GATE_SCHEMA = 'pilot2d://schemas/gate/v1';

const TOP_KEYS = new Set(['$schema', 'name', 'runtime', 'visual', 'outputs']);
const RUNTIME_KEYS = new Set([
  'minAvgFps',
  'min1PctLowFps',
  'maxRuntimeErrors',
  'maxStartupMs',
  'maxDrawCalls',
  'warmupFrames',
  'maxFrameSpikeMs',
  'maxP99FrameMs',
]);
const VISUAL_KEYS = new Set([
  'nonBlankMinVariance',
  'paletteMinCompliantRatio',
  'maxUnauthorizedChromaPct',
  'roiMinContrastRatio',
  'timelineSwitchMinDiffRatio',
]);
const OUTPUT_KEYS = new Set(['contactSheet', 'htmlReport', 'videoClipSec']);

export function validateGate(data) {
  const c = createErrorCollector();
  if (!checkNoPollution(data, c)) return c.result();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected object');
    return c.result();
  }

  checkUnknownKeys(data, TOP_KEYS, '', c);

  if (data.$schema !== undefined && data.$schema !== GATE_SCHEMA) {
    c.add('/$schema', `Expected "${GATE_SCHEMA}"`);
  }
  if (!isNonEmptyString(data.name)) {
    c.add('/name', 'Required non-empty string');
  }

  // runtime
  if (!isPlainObject(data.runtime)) {
    c.add('/runtime', 'Required object');
  } else {
    checkUnknownKeys(data.runtime, RUNTIME_KEYS, '/runtime', c);
    checkNumberRange(data.runtime.minAvgFps, '/runtime/minAvgFps', c, { min: 0, max: 1000 });
    checkNumberRange(data.runtime.min1PctLowFps, '/runtime/min1PctLowFps', c, { min: 0, max: 1000 });
    checkNumberRange(data.runtime.maxRuntimeErrors, '/runtime/maxRuntimeErrors', c, {
      min: 0,
      max: 1_000_000,
      integer: true,
    });
    checkNumberRange(data.runtime.maxStartupMs, '/runtime/maxStartupMs', c, { min: 0, max: 600_000 });
    checkNumberRange(data.runtime.maxDrawCalls, '/runtime/maxDrawCalls', c, {
      min: 1,
      max: 1_000_000,
      integer: true,
    });
    if (data.runtime.warmupFrames !== undefined) {
      checkNumberRange(data.runtime.warmupFrames, '/runtime/warmupFrames', c, {
        min: 0,
        max: 600,
        integer: true,
      });
    }
    if (data.runtime.maxFrameSpikeMs !== undefined) {
      const ok = checkNumberRange(data.runtime.maxFrameSpikeMs, '/runtime/maxFrameSpikeMs', c, {
        min: 0,
        max: 600_000,
      });
      if (ok && data.runtime.maxFrameSpikeMs <= 0) {
        c.add('/runtime/maxFrameSpikeMs', 'Must be > 0');
      }
    }
    if (data.runtime.maxP99FrameMs !== undefined) {
      const ok = checkNumberRange(data.runtime.maxP99FrameMs, '/runtime/maxP99FrameMs', c, {
        min: 0,
        max: 600_000,
      });
      if (ok && data.runtime.maxP99FrameMs <= 0) {
        c.add('/runtime/maxP99FrameMs', 'Must be > 0');
      }
    }
  }

  // visual
  if (!isPlainObject(data.visual)) {
    c.add('/visual', 'Required object');
  } else {
    checkUnknownKeys(data.visual, VISUAL_KEYS, '/visual', c);
    checkNumberRange(data.visual.nonBlankMinVariance, '/visual/nonBlankMinVariance', c, {
      min: 0,
      max: 100_000,
    });
    checkNumberRange(
      data.visual.paletteMinCompliantRatio,
      '/visual/paletteMinCompliantRatio',
      c,
      { min: 0, max: 1 },
    );
    checkNumberRange(
      data.visual.maxUnauthorizedChromaPct,
      '/visual/maxUnauthorizedChromaPct',
      c,
      { min: 0, max: 100 },
    );
    checkNumberRange(data.visual.roiMinContrastRatio, '/visual/roiMinContrastRatio', c, {
      min: 1,
      max: 21,
    });
    checkNumberRange(
      data.visual.timelineSwitchMinDiffRatio,
      '/visual/timelineSwitchMinDiffRatio',
      c,
      { min: 0, max: 1 },
    );
  }

  // outputs
  if (!isPlainObject(data.outputs)) {
    c.add('/outputs', 'Required object');
  } else {
    checkUnknownKeys(data.outputs, OUTPUT_KEYS, '/outputs', c);
    for (const boolKey of ['contactSheet', 'htmlReport']) {
      if (typeof data.outputs[boolKey] !== 'boolean') {
        c.add(joinPointer('/outputs', boolKey), 'Expected boolean');
      }
    }
    checkNumberRange(data.outputs.videoClipSec, '/outputs/videoClipSec', c, {
      min: 0,
      max: 600,
    });
  }

  return c.result();
}
