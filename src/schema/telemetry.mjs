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

export const TELEMETRY_SCHEMA = 'pilot2d://schemas/telemetry/v1';

const TOP_KEYS = new Set([
  '$schema',
  'runner',
  'engineVersion',
  'seed',
  'resolution',
  'fixedFps',
  'warmupFrames',
  'startupMs',
  'maxStartupMs',
  'sessionStartupMs',
  'runtimeErrors',
  'warnings',
  'avgFps',
  'onePercentLowFps',
  'maxFrameSpikeMs',
  'p99FrameMs',
  'maxDrawCalls',
  'checkpoints',
  'filmstrips',
  'remote',
]);
const FILMSTRIP_TELEM_KEYS = new Set([
  'id',
  'output',
  'reportFile',
  'checkpointId',
  'frameCount',
  'annotated',
  'frames',
]);
const FILMSTRIP_FRAME_KEYS = new Set([
  'frame',
  'file',
  'state',
  'clip',
  'phase',
  'hitboxRects',
  'centroid',
]);
const REMOTE_KEYS = new Set([
  'mode',
  'hostAlias',
  'gpuName',
  'renderingDriver',
  'softwareRenderer',
  'syncMode',
  'filesUploaded',
  'filesDeleted',
  'bytesTransferred',
  'syncMs',
  'remoteRunMs',
  'pullMs',
]);
const SSH_HOST_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REMOTE_MODES = new Set(['remote-gpu', 'linux-vm-xvfb']);
const REMOTE_SYNC_MODES = new Set(['delta', 'full']);
const REMOTE_RENDERING_DRIVERS = new Set(['auto', 'vulkan', 'd3d12', 'opengl3']);
const HOST_HOME_PREFIX = '/Use' + 'rs/';
const CHECKPOINT_KEYS = new Set([
  'id',
  'frameFile',
  'frameIndex',
  'avgFps',
  'drawCalls',
  'errors',
  'rois',
  'customMetrics',
]);

export function validateTelemetry(data) {
  const c = createErrorCollector();
  if (!checkNoPollution(data, c)) return c.result();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected object');
    return c.result();
  }

  checkUnknownKeys(data, TOP_KEYS, '', c);

  if (data.$schema !== undefined && data.$schema !== TELEMETRY_SCHEMA) {
    c.add('/$schema', `Expected "${TELEMETRY_SCHEMA}"`);
  }
  if (!isNonEmptyString(data.runner)) {
    c.add('/runner', 'Required non-empty string');
  }
  if (!isNonEmptyString(data.engineVersion)) {
    c.add('/engineVersion', 'Required non-empty string');
  }
  checkNumberRange(data.seed, '/seed', c, { min: 0, max: 0xffffffff, integer: true });

  if (!Array.isArray(data.resolution) || data.resolution.length !== 2) {
    c.add('/resolution', 'Required [width, height] tuple');
  } else {
    checkNumberRange(data.resolution[0], '/resolution/0', c, { min: 1, max: 16384, integer: true });
    checkNumberRange(data.resolution[1], '/resolution/1', c, { min: 1, max: 16384, integer: true });
  }

  checkNumberRange(data.fixedFps, '/fixedFps', c, { min: 1, max: 240, integer: true });
  if (data.warmupFrames !== undefined) {
    checkNumberRange(data.warmupFrames, '/warmupFrames', c, { min: 0, integer: true });
  }
  checkNumberRange(data.startupMs, '/startupMs', c, { min: 0, max: 600_000 });
  if (data.maxStartupMs !== undefined) {
    checkNumberRange(data.maxStartupMs, '/maxStartupMs', c, { min: 0 });
  }
  if (data.sessionStartupMs !== undefined) {
    if (!Array.isArray(data.sessionStartupMs)) {
      c.add('/sessionStartupMs', 'Expected array of numbers');
    } else {
      data.sessionStartupMs.forEach((val, idx) => {
        checkNumberRange(val, joinPointer('/sessionStartupMs', idx), c, { min: 0 });
      });
    }
  }
  checkNumberRange(data.runtimeErrors, '/runtimeErrors', c, {
    min: 0,
    max: 1_000_000,
    integer: true,
  });
  checkNumberRange(data.warnings, '/warnings', c, { min: 0, max: 1_000_000, integer: true });
  checkNumberRange(data.avgFps, '/avgFps', c, { min: 0, max: 10_000 });
  checkNumberRange(data.onePercentLowFps, '/onePercentLowFps', c, { min: 0, max: 10_000 });
  if (data.maxFrameSpikeMs !== undefined) {
    checkNumberRange(data.maxFrameSpikeMs, '/maxFrameSpikeMs', c, { min: 0, max: 600_000 });
  }
  if (data.p99FrameMs !== undefined) {
    checkNumberRange(data.p99FrameMs, '/p99FrameMs', c, { min: 0, max: 600_000 });
  }
  checkNumberRange(data.maxDrawCalls, '/maxDrawCalls', c, {
    min: 0,
    max: 1_000_000,
    integer: true,
  });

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
    checkUnknownKeys(cp, CHECKPOINT_KEYS, ptr, c);

    if (!isNonEmptyString(cp.id)) {
      c.add(joinPointer(ptr, 'id'), 'Required non-empty string');
    } else if (seenIds.has(cp.id)) {
      c.add(joinPointer(ptr, 'id'), `Duplicate checkpoint id "${cp.id}"`);
    } else {
      seenIds.add(cp.id);
    }

    if (!isSafeRelativePath(cp.frameFile)) {
      c.add(joinPointer(ptr, 'frameFile'), 'Required safe relative image filename');
    }
    checkNumberRange(cp.frameIndex, joinPointer(ptr, 'frameIndex'), c, {
      min: 0,
      max: 100_000_000,
      integer: true,
    });
    checkNumberRange(cp.avgFps, joinPointer(ptr, 'avgFps'), c, { min: 0, max: 10_000 });
    checkNumberRange(cp.drawCalls, joinPointer(ptr, 'drawCalls'), c, {
      min: 0,
      max: 1_000_000,
      integer: true,
    });
    checkNumberRange(cp.errors, joinPointer(ptr, 'errors'), c, {
      min: 0,
      max: 1_000_000,
      integer: true,
    });

    if (cp.rois !== undefined) {
      if (!Array.isArray(cp.rois)) {
        c.add(joinPointer(ptr, 'rois'), 'Expected array');
      } else {
        cp.rois.forEach((roi, rIdx) => {
          const rPtr = joinPointer(joinPointer(ptr, 'rois'), rIdx);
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

    if (cp.customMetrics !== undefined && !isPlainObject(cp.customMetrics)) {
      c.add(joinPointer(ptr, 'customMetrics'), 'Expected object');
    }
  });

  if (data.filmstrips !== undefined) {
    if (!Array.isArray(data.filmstrips) || data.filmstrips.length > 8) {
      c.add('/filmstrips', 'Expected array of at most 8 filmstrip entries');
    } else {
      data.filmstrips.forEach((fsItem, idx) => {
        const fPtr = joinPointer('/filmstrips', idx);
        if (!isPlainObject(fsItem)) {
          c.add(fPtr, 'Expected filmstrip telemetry object');
          return;
        }
        checkUnknownKeys(fsItem, FILMSTRIP_TELEM_KEYS, fPtr, c);
        if (!isNonEmptyString(fsItem.id) || containsHostPath(fsItem.id)) {
          c.add(joinPointer(fPtr, 'id'), 'Required id without host paths');
        }
        if (
          !isSafeRelativePath(fsItem.output) ||
          !fsItem.output.toLowerCase().endsWith('.png') ||
          containsHostPath(fsItem.output)
        ) {
          c.add(joinPointer(fPtr, 'output'), 'Required safe relative .png output without host paths');
        }
        if (fsItem.reportFile !== undefined && fsItem.reportFile !== null) {
          if (!isSafeRelativePath(fsItem.reportFile) || containsHostPath(fsItem.reportFile)) {
            c.add(joinPointer(fPtr, 'reportFile'), 'Expected safe relative reportFile without host paths');
          }
        }
        if (fsItem.checkpointId !== undefined && (!isNonEmptyString(fsItem.checkpointId) || containsHostPath(fsItem.checkpointId))) {
          c.add(joinPointer(fPtr, 'checkpointId'), 'Expected checkpointId without host paths');
        }
        if (fsItem.frameCount !== undefined) {
          checkNumberRange(fsItem.frameCount, joinPointer(fPtr, 'frameCount'), c, {
            min: 0,
            max: 24,
            integer: true,
          });
        }
        if (fsItem.annotated !== undefined && typeof fsItem.annotated !== 'boolean') {
          c.add(joinPointer(fPtr, 'annotated'), 'Expected boolean');
        }
        if (fsItem.frames !== undefined) {
          if (!Array.isArray(fsItem.frames) || fsItem.frames.length > 24) {
            c.add(joinPointer(fPtr, 'frames'), 'Expected array of at most 24 filmstrip frame entries');
          } else {
            fsItem.frames.forEach((fr, frIdx) => {
              const sPtr = joinPointer(joinPointer(fPtr, 'frames'), frIdx);
              if (!isPlainObject(fr)) {
                c.add(sPtr, 'Expected frame object');
                return;
              }
              checkUnknownKeys(fr, FILMSTRIP_FRAME_KEYS, sPtr, c);
              checkNumberRange(fr.frame, joinPointer(sPtr, 'frame'), c, {
                min: 0,
                max: 100_000,
                integer: true,
              });
              if (fr.file !== undefined && (!isSafeRelativePath(fr.file) || containsHostPath(fr.file))) {
                c.add(joinPointer(sPtr, 'file'), 'Expected safe relative image file without host paths');
              }
              for (const strKey of ['state', 'clip', 'phase']) {
                if (fr[strKey] !== undefined && fr[strKey] !== null && (typeof fr[strKey] !== 'string' || containsHostPath(fr[strKey]))) {
                  c.add(joinPointer(sPtr, strKey), 'Expected string without host paths');
                }
              }
              if (fr.hitboxRects !== undefined) {
                if (!Array.isArray(fr.hitboxRects) || fr.hitboxRects.length > 32) {
                  c.add(joinPointer(sPtr, 'hitboxRects'), 'Expected array of [x, y, w, h] rects');
                } else {
                  fr.hitboxRects.forEach((r, rIdx) => {
                    const rPtr = joinPointer(joinPointer(sPtr, 'hitboxRects'), rIdx);
                    if (!Array.isArray(r) || r.length !== 4 || r.some((n) => !isFiniteNumber(n))) {
                      c.add(rPtr, 'Expected [x, y, w, h] finite number tuple');
                    }
                  });
                }
              }
              if (fr.centroid !== undefined && fr.centroid !== null) {
                if (
                  !Array.isArray(fr.centroid) ||
                  fr.centroid.length !== 2 ||
                  !isFiniteNumber(fr.centroid[0]) ||
                  !isFiniteNumber(fr.centroid[1])
                ) {
                  c.add(joinPointer(sPtr, 'centroid'), 'Expected [x, y] finite tuple or null');
                }
              }
            });
          }
        }
      });
    }
  }

  if (data.remote !== undefined) {
    if (!isPlainObject(data.remote)) {
      c.add('/remote', 'Expected object');
    } else {
      checkUnknownKeys(data.remote, REMOTE_KEYS, '/remote', c);
      if (!REMOTE_MODES.has(data.remote.mode)) {
        c.add('/remote/mode', 'Expected "remote-gpu" or "linux-vm-xvfb"');
      }
      if (!isNonEmptyString(data.remote.hostAlias) || !SSH_HOST_ALIAS_RE.test(data.remote.hostAlias)) {
        c.add('/remote/hostAlias', `Required host alias matching ${SSH_HOST_ALIAS_RE}`);
      }
      if (data.remote.gpuName !== undefined && data.remote.gpuName !== null) {
        if (typeof data.remote.gpuName !== 'string') {
          c.add('/remote/gpuName', 'Expected string or null');
        } else if (
          data.remote.gpuName.length > 200 ||
          /[\x00-\x1f\x7f]/.test(data.remote.gpuName) ||
          data.remote.gpuName.includes(HOST_HOME_PREFIX) ||
          data.remote.gpuName.includes('\\')
        ) {
          c.add('/remote/gpuName', `Invalid gpuName (max 200 chars, no control chars, "${HOST_HOME_PREFIX}", or "\\")`);
        }
      }
      if (
        data.remote.renderingDriver !== undefined &&
        !REMOTE_RENDERING_DRIVERS.has(data.remote.renderingDriver)
      ) {
        c.add('/remote/renderingDriver', 'Expected one of: auto, vulkan, d3d12, opengl3');
      }
      if (
        data.remote.softwareRenderer !== undefined &&
        typeof data.remote.softwareRenderer !== 'boolean'
      ) {
        c.add('/remote/softwareRenderer', 'Expected boolean');
      }
      if (!REMOTE_SYNC_MODES.has(data.remote.syncMode)) {
        c.add('/remote/syncMode', 'Expected "delta" or "full"');
      }
      checkNumberRange(data.remote.filesUploaded, '/remote/filesUploaded', c, { min: 0, integer: true });
      checkNumberRange(data.remote.filesDeleted, '/remote/filesDeleted', c, { min: 0, integer: true });
      checkNumberRange(data.remote.bytesTransferred, '/remote/bytesTransferred', c, { min: 0, integer: true });
      checkNumberRange(data.remote.syncMs, '/remote/syncMs', c, { min: 0 });
      checkNumberRange(data.remote.remoteRunMs, '/remote/remoteRunMs', c, { min: 0 });
      checkNumberRange(data.remote.pullMs, '/remote/pullMs', c, { min: 0 });
    }
  }

  return c.result();
}
