import { containsHostPath } from './export.mjs';
import {
  createErrorCollector,
  isPlainObject,
  isNonEmptyString,
  isFiniteNumber,
  isSafeRelativePath,
  checkNoPollution,
  checkUnknownKeys,
  checkNumberRange,
  joinPointer,
} from './validator.mjs';

export const REPLAY_SCHEMA = 'pilot2d://schemas/replay/v1';
export const REPLAY_SCHEMA_V2 = 'pilot2d://schemas/replay/v2';

export const MAX_INPUT_TAPE_ENTRIES = 10_000;
export const MAX_INPUT_TAPE_TOKENS = 32;
export const MAX_FILMSTRIPS = 8;
const SAFE_INPUT_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,63}$/;
const FILMSTRIP_KEYS = new Set([
  'id',
  'output',
  'startFrame',
  'endFrame',
  'stepFrames',
  'maxFrames',
  'annotate',
]);

const TOP_KEYS_V1 = new Set([
  '$schema',
  'name',
  'seed',
  'resolution',
  'fixedFps',
  'warmupFrames',
  'checkpoints',
]);
const TOP_KEYS_V2 = new Set([
  ...TOP_KEYS_V1,
  'schemaVersion',
  'fixedPhysicsFps',
  'debugOverlay',
  'debugCollisions',
  'filmstrips',
]);
const CHECKPOINT_KEYS_V1 = new Set([
  'id',
  'launchArgs',
  'continueFrom',
  'waitFrames',
  'actions',
  'roiCheck',
  'capture',
  'assert',
]);
const CHECKPOINT_KEYS_V2 = new Set([
  ...CHECKPOINT_KEYS_V1,
  'inputTape',
  'filmstrips',
]);
const INPUT_TAPE_KEYS = new Set([
  'frame',
  'holdKeys',
  'pressKeys',
  'holdActions',
  'pressActions',
  'aimVec',
]);
const ACTION_TYPES = new Set([
  'key',
  'mouseMove',
  'mouseClick',
  'mouseDrag',
  'action',
  'waitFrames',
]);
const ASSERT_KEYS = new Set([
  'nonBlank',
  'zeroErrors',
  'paletteCheck',
  'frameDiffFrom',
  'minDiffRatio',
]);

function checkInputTokenArray(value, pointer, c) {
  if (!Array.isArray(value)) {
    c.add(pointer, 'Expected array of safe key/action strings');
    return;
  }
  if (value.length > MAX_INPUT_TAPE_TOKENS) {
    c.add(pointer, `Expected at most ${MAX_INPUT_TAPE_TOKENS} entries per frame`);
    return;
  }
  for (let i = 0; i < value.length; i += 1) {
    const token = value[i];
    const tPtr = joinPointer(pointer, i);
    if (
      typeof token !== 'string' ||
      token.length === 0 ||
      token.length > 64 ||
      token.includes('\0') ||
      token.includes('\n') ||
      token.includes('\r') ||
      !SAFE_INPUT_TOKEN_RE.test(token)
    ) {
      c.add(tPtr, `Invalid key/action name "${String(token)}" (must match ${SAFE_INPUT_TOKEN_RE})`);
    }
  }
}

function checkFilmstripsArray(list, pointer, c, seenIds = new Set(), seenOutputs = new Set()) {
  if (!Array.isArray(list)) {
    c.add(pointer, 'Expected array of filmstrip specs');
    return;
  }
  if (list.length > MAX_FILMSTRIPS) {
    c.add(pointer, `Expected at most ${MAX_FILMSTRIPS} filmstrip entries`);
    return;
  }
  for (let i = 0; i < list.length; i += 1) {
    const fsSpec = list[i];
    const ptr = joinPointer(pointer, i);
    if (!isPlainObject(fsSpec)) {
      c.add(ptr, 'Expected filmstrip object');
      continue;
    }
    checkUnknownKeys(fsSpec, FILMSTRIP_KEYS, ptr, c);
    if (!isNonEmptyString(fsSpec.id) || !SAFE_INPUT_TOKEN_RE.test(fsSpec.id) || containsHostPath(fsSpec.id)) {
      c.add(joinPointer(ptr, 'id'), 'Required safe filmstrip id slug without host paths');
    } else if (seenIds.has(fsSpec.id)) {
      c.add(joinPointer(ptr, 'id'), `Duplicate filmstrip id "${fsSpec.id}"`);
    } else {
      seenIds.add(fsSpec.id);
    }
    if (
      !isSafeRelativePath(fsSpec.output) ||
      !fsSpec.output.toLowerCase().endsWith('.png') ||
      containsHostPath(fsSpec.output)
    ) {
      c.add(joinPointer(ptr, 'output'), 'Required safe relative .png output path without host paths');
    } else {
      let normOut = fsSpec.output.trim();
      while (normOut.startsWith('./')) normOut = normOut.slice(2);
      const keyOut = normOut.toLowerCase();
      if (seenOutputs.has(keyOut)) {
        c.add(joinPointer(ptr, 'output'), `Duplicate filmstrip output path "${fsSpec.output}"`);
      } else {
        seenOutputs.add(keyOut);
      }
    }
    const okStart = checkNumberRange(fsSpec.startFrame, joinPointer(ptr, 'startFrame'), c, {
      min: 0,
      max: 9999,
      integer: true,
    });
    const okEnd = checkNumberRange(fsSpec.endFrame, joinPointer(ptr, 'endFrame'), c, {
      min: 1,
      max: 10000,
      integer: true,
    });
    if (okStart && okEnd && fsSpec.startFrame >= fsSpec.endFrame) {
      c.add(joinPointer(ptr, 'endFrame'), `endFrame (${fsSpec.endFrame}) must be > startFrame (${fsSpec.startFrame})`);
    }
    checkNumberRange(fsSpec.stepFrames, joinPointer(ptr, 'stepFrames'), c, {
      min: 1,
      max: 60,
      integer: true,
    });
    if (fsSpec.maxFrames !== undefined) {
      checkNumberRange(fsSpec.maxFrames, joinPointer(ptr, 'maxFrames'), c, {
        min: 1,
        max: 24,
        integer: true,
      });
    }
    if (fsSpec.annotate !== undefined && typeof fsSpec.annotate !== 'boolean') {
      c.add(joinPointer(ptr, 'annotate'), 'Expected boolean');
    }
  }
}

export function validateReplay(data) {
  const c = createErrorCollector();
  if (!checkNoPollution(data, c)) return c.result();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected object');
    return c.result();
  }

  let isV2 = false;
  if (data.$schema !== undefined) {
    if (data.$schema === REPLAY_SCHEMA_V2) {
      isV2 = true;
    } else if (data.$schema !== REPLAY_SCHEMA) {
      c.add('/$schema', `Expected "${REPLAY_SCHEMA}" or "${REPLAY_SCHEMA_V2}"`);
    }
  }
  if (data.schemaVersion !== undefined) {
    if (data.schemaVersion === 2) {
      if (data.$schema === REPLAY_SCHEMA) {
        c.add('/schemaVersion', `schemaVersion 2 conflicts with $schema "${REPLAY_SCHEMA}"`);
      }
      isV2 = true;
    } else if (data.schemaVersion === 1) {
      if (data.$schema === REPLAY_SCHEMA_V2) {
        c.add('/schemaVersion', `schemaVersion 1 conflicts with $schema "${REPLAY_SCHEMA_V2}"`);
      }
    } else {
      c.add('/schemaVersion', 'Expected 1 or 2');
    }
  }

  checkUnknownKeys(data, isV2 ? TOP_KEYS_V2 : TOP_KEYS_V1, '', c);

  if (!isNonEmptyString(data.name)) {
    c.add('/name', 'Required non-empty string');
  }
  checkNumberRange(data.seed, '/seed', c, { min: 0, max: 0xffffffff, integer: true });

  if (!Array.isArray(data.resolution) || data.resolution.length !== 2) {
    c.add('/resolution', 'Required [width, height] tuple');
  } else {
    checkNumberRange(data.resolution[0], '/resolution/0', c, { min: 1, max: 16384, integer: true });
    checkNumberRange(data.resolution[1], '/resolution/1', c, { min: 1, max: 16384, integer: true });
  }

  if (isV2 && data.fixedPhysicsFps !== undefined) {
    checkNumberRange(data.fixedPhysicsFps, '/fixedPhysicsFps', c, { min: 15, max: 240, integer: true });
  }
  if (data.fixedFps !== undefined || !(isV2 && data.fixedPhysicsFps !== undefined)) {
    checkNumberRange(data.fixedFps, '/fixedFps', c, { min: 1, max: 240, integer: true });
  }
  if (data.warmupFrames !== undefined) {
    checkNumberRange(data.warmupFrames, '/warmupFrames', c, { min: 0, max: 600, integer: true });
  }
  const seenFilmstripIds = new Set();
  const seenFilmstripOutputs = new Set();
  if (isV2) {
    for (const boolKey of ['debugOverlay', 'debugCollisions']) {
      if (data[boolKey] !== undefined && typeof data[boolKey] !== 'boolean') {
        c.add(`/${boolKey}`, 'Expected boolean');
      }
    }
    if (data.filmstrips !== undefined) {
      checkFilmstripsArray(data.filmstrips, '/filmstrips', c, seenFilmstripIds, seenFilmstripOutputs);
    }
  }

  if (!Array.isArray(data.checkpoints) || data.checkpoints.length === 0) {
    c.add('/checkpoints', 'Required non-empty array');
    return c.result();
  }

  const seenIds = new Set();
  data.checkpoints.forEach((cp, idx) => {
    const ptr = joinPointer('/checkpoints', idx);
    if (!isPlainObject(cp)) {
      c.add(ptr, 'Expected object');
      return;
    }
    checkUnknownKeys(cp, isV2 ? CHECKPOINT_KEYS_V2 : CHECKPOINT_KEYS_V1, ptr, c);

    if (!isNonEmptyString(cp.id)) {
      c.add(joinPointer(ptr, 'id'), 'Required non-empty string');
    } else if (seenIds.has(cp.id)) {
      c.add(joinPointer(ptr, 'id'), `Duplicate checkpoint id "${cp.id}"`);
    }

    if (cp.launchArgs !== undefined) {
      if (!Array.isArray(cp.launchArgs) || cp.launchArgs.some((a) => typeof a !== 'string' || a.includes('\0'))) {
        c.add(joinPointer(ptr, 'launchArgs'), 'Expected array of strings without NUL bytes');
      }
    }

    if (cp.continueFrom !== undefined) {
      if (!isNonEmptyString(cp.continueFrom)) {
        c.add(joinPointer(ptr, 'continueFrom'), 'Expected non-empty checkpoint id string');
      } else if (!seenIds.has(cp.continueFrom)) {
        c.add(
          joinPointer(ptr, 'continueFrom'),
          `References unknown or later checkpoint "${cp.continueFrom}"`,
        );
      }
    }

    if (cp.waitFrames !== undefined) {
      checkNumberRange(cp.waitFrames, joinPointer(ptr, 'waitFrames'), c, {
        min: 0,
        max: 100_000,
        integer: true,
      });
    }

    if (cp.actions !== undefined) {
      if (!Array.isArray(cp.actions)) {
        c.add(joinPointer(ptr, 'actions'), 'Expected array');
      } else {
        cp.actions.forEach((act, aIdx) => {
          const aPtr = joinPointer(joinPointer(ptr, 'actions'), aIdx);
          if (!isPlainObject(act)) {
            c.add(aPtr, 'Expected object');
            return;
          }
          if (!ACTION_TYPES.has(act.type)) {
            c.add(joinPointer(aPtr, 'type'), `Expected one of: ${[...ACTION_TYPES].join(', ')}`);
            return;
          }
          if (act.type === 'key' && !isNonEmptyString(act.key)) {
            c.add(joinPointer(aPtr, 'key'), 'Required non-empty key name');
          }
          if (act.type === 'action' && !isNonEmptyString(act.name)) {
            c.add(joinPointer(aPtr, 'name'), 'Required non-empty action name');
          }
          if (act.type === 'waitFrames') {
            checkNumberRange(act.frames, joinPointer(aPtr, 'frames'), c, {
              min: 0,
              max: 100_000,
              integer: true,
            });
          }
          if (act.type === 'mouseMove' || act.type === 'mouseClick') {
            checkNumberRange(act.x, joinPointer(aPtr, 'x'), c, { min: 0, max: 16384 });
            checkNumberRange(act.y, joinPointer(aPtr, 'y'), c, { min: 0, max: 16384 });
          }
          if (act.type === 'mouseDrag') {
            for (const key of ['fromX', 'fromY', 'toX', 'toY']) {
              checkNumberRange(act[key], joinPointer(aPtr, key), c, { min: 0, max: 16384 });
            }
          }
        });
      }
    }

    if (isV2 && cp.inputTape !== undefined) {
      const tapePtr = joinPointer(ptr, 'inputTape');
      if (!Array.isArray(cp.inputTape)) {
        c.add(tapePtr, 'Expected array');
      } else if (cp.inputTape.length > MAX_INPUT_TAPE_ENTRIES) {
        c.add(tapePtr, `Expected at most ${MAX_INPUT_TAPE_ENTRIES} inputTape entries`);
      } else {
        let prevFrame = -1;
        for (let tIdx = 0; tIdx < cp.inputTape.length; tIdx += 1) {
          const entry = cp.inputTape[tIdx];
          const tPtr = joinPointer(tapePtr, tIdx);
          if (!isPlainObject(entry)) {
            c.add(tPtr, 'Expected object');
            continue;
          }
          checkUnknownKeys(entry, INPUT_TAPE_KEYS, tPtr, c);
          const okFrame = checkNumberRange(entry.frame, joinPointer(tPtr, 'frame'), c, {
            min: 0,
            max: 100_000_000,
            integer: true,
          });
          if (okFrame) {
            if (entry.frame < prevFrame) {
              c.add(
                joinPointer(tPtr, 'frame'),
                `inputTape frames must be non-decreasing (${entry.frame} < ${prevFrame})`,
              );
            }
            prevFrame = entry.frame;
          }
          for (const arrKey of ['holdKeys', 'pressKeys', 'holdActions', 'pressActions']) {
            if (entry[arrKey] !== undefined) {
              checkInputTokenArray(entry[arrKey], joinPointer(tPtr, arrKey), c);
            }
          }
          if (entry.aimVec !== undefined) {
            const avPtr = joinPointer(tPtr, 'aimVec');
            if (
              !Array.isArray(entry.aimVec) ||
              entry.aimVec.length !== 2 ||
              !isFiniteNumber(entry.aimVec[0]) ||
              !isFiniteNumber(entry.aimVec[1])
            ) {
              c.add(avPtr, 'Expected [x, y] finite number tuple');
            }
          }
        }
      }
    }

    if (isV2 && cp.filmstrips !== undefined) {
      checkFilmstripsArray(cp.filmstrips, joinPointer(ptr, 'filmstrips'), c, seenFilmstripIds, seenFilmstripOutputs);
    }

    if (cp.roiCheck !== undefined) {
      if (!Array.isArray(cp.roiCheck)) {
        c.add(joinPointer(ptr, 'roiCheck'), 'Expected array');
      } else {
        cp.roiCheck.forEach((roi, rIdx) => {
          const rPtr = joinPointer(joinPointer(ptr, 'roiCheck'), rIdx);
          if (!isPlainObject(roi)) {
            c.add(rPtr, 'Expected object');
            return;
          }
          checkUnknownKeys(roi, new Set(['id', 'rectNorm']), rPtr, c);
          if (!isNonEmptyString(roi.id)) {
            c.add(joinPointer(rPtr, 'id'), 'Required non-empty string');
          }
          if (!Array.isArray(roi.rectNorm) || roi.rectNorm.length !== 4) {
            c.add(joinPointer(rPtr, 'rectNorm'), 'Required [x, y, w, h] normalized tuple');
          } else {
            const [x, y, w, h] = roi.rectNorm;
            checkNumberRange(x, joinPointer(joinPointer(rPtr, 'rectNorm'), 0), c, { min: 0, max: 1 });
            checkNumberRange(y, joinPointer(joinPointer(rPtr, 'rectNorm'), 1), c, { min: 0, max: 1 });
            checkNumberRange(w, joinPointer(joinPointer(rPtr, 'rectNorm'), 2), c, { min: 0, max: 1 });
            checkNumberRange(h, joinPointer(joinPointer(rPtr, 'rectNorm'), 3), c, { min: 0, max: 1 });
            if (isFiniteNumber(x) && isFiniteNumber(w) && (w <= 0 || x + w > 1.0001)) {
              c.add(joinPointer(rPtr, 'rectNorm'), 'Invalid horizontal bounds (w > 0 and x + w <= 1)');
            }
            if (isFiniteNumber(y) && isFiniteNumber(h) && (h <= 0 || y + h > 1.0001)) {
              c.add(joinPointer(rPtr, 'rectNorm'), 'Invalid vertical bounds (h > 0 and y + h <= 1)');
            }
          }
        });
      }
    }

    if (!isSafeRelativePath(cp.capture)) {
      c.add(joinPointer(ptr, 'capture'), 'Required safe relative capture filename');
    }

    if (cp.assert !== undefined) {
      if (!isPlainObject(cp.assert)) {
        c.add(joinPointer(ptr, 'assert'), 'Expected object');
      } else {
        checkUnknownKeys(cp.assert, ASSERT_KEYS, joinPointer(ptr, 'assert'), c);
        for (const boolKey of ['nonBlank', 'zeroErrors', 'paletteCheck']) {
          if (cp.assert[boolKey] !== undefined && typeof cp.assert[boolKey] !== 'boolean') {
            c.add(joinPointer(joinPointer(ptr, 'assert'), boolKey), 'Expected boolean');
          }
        }
        if (cp.assert.frameDiffFrom !== undefined) {
          if (!isNonEmptyString(cp.assert.frameDiffFrom)) {
            c.add(joinPointer(joinPointer(ptr, 'assert'), 'frameDiffFrom'), 'Expected non-empty checkpoint id');
          } else if (!seenIds.has(cp.assert.frameDiffFrom)) {
            c.add(
              joinPointer(joinPointer(ptr, 'assert'), 'frameDiffFrom'),
              `References unknown or later checkpoint "${cp.assert.frameDiffFrom}"`,
            );
          }
        }
        if (cp.assert.minDiffRatio !== undefined) {
          checkNumberRange(cp.assert.minDiffRatio, joinPointer(joinPointer(ptr, 'assert'), 'minDiffRatio'), c, {
            min: 0,
            max: 1,
          });
        }
      }
    }

    if (isNonEmptyString(cp.id)) {
      seenIds.add(cp.id);
    }
  });

  return c.result();
}
