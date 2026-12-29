import { containsHostPath } from './export.mjs';
import {
  checkNoPollution,
  checkNumberRange,
  checkUnknownKeys,
  createErrorCollector,
  isFiniteNumber,
  isNonEmptyString,
  isPlainObject,
  isSafeRelativePath,
  joinPointer,
} from './validator.mjs';

export const LEVEL_COLLISION_SCHEMA_URI = 'pilot2d://schemas/level-collision/v1';
export const LEVEL_LINT_REPORT_SCHEMA_URI = 'pilot2d://schemas/level-lint-report/v1';

export const LEVEL_MAX_SOLIDS = 5000;
export const LEVEL_MAX_HAZARDS = 2000;
export const LEVEL_MAX_OCCLUDERS = 2000;
export const LEVEL_MAX_OCCLUDER_POINTS = 1000;
export const LEVEL_MAX_GRID_CELLS = 250_000;

const LEVEL_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'levelId',
  'title',
  'name',
  'bounds',
  'gridSize',
  'actor',
  'spawns',
  'goals',
  'solids',
  'hazards',
  'occluders',
  'mechanisms',
  'meta',
]);

const BOUNDS_KEYS = new Set(['x', 'y', 'w', 'h']);
const ACTOR_KEYS = new Set([
  'width',
  'height',
  'maxJumpHeight',
  'maxJumpDistance',
  'maxStepHeight',
]);
const POINT_NODE_KEYS = new Set(['id', 'x', 'y']);
const SOLID_KEYS = new Set(['id', 'x', 'y', 'w', 'h', 'oneWay', 'destructible']);
const HAZARD_KEYS = new Set(['id', 'x', 'y', 'w', 'h']);
const OCCLUDER_KEYS = new Set(['id', 'points', 'closed', 'linkedSolid']);

const REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'ok',
  'inputFile',
  'inputMode',
  'grid',
  'counts',
  'goalStatus',
  'softlockPockets',
  'boundaryLeaks',
  'findings',
  'createdAt',
]);
const REPORT_GRID_KEYS = new Set([
  'cols',
  'rows',
  'gridSize',
  'standableNodesStatic',
  'standableNodesPass2',
]);
const REPORT_COUNTS_KEYS = new Set([
  'spawns',
  'goals',
  'solids',
  'hazards',
  'occluders',
  'errors',
  'warnings',
]);
const GOAL_STATUS_KEYS = new Set(['id', 'status']);
const POCKET_KEYS = new Set(['x', 'y', 'count']);
const LEAK_KEYS = new Set(['x', 'y', 'direction']);
const FINDING_KEYS = new Set(['code', 'severity', 'message', 'id', 'x', 'y']);

const ALLOWED_GOAL_STATUSES = new Set(['static', 'destructible', 'unreachable']);
const ALLOWED_LEAK_DIRS = new Set(['left', 'right', 'bottom']);
const ALLOWED_SEVERITIES = new Set(['error', 'warning']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

function checkRect(obj, keys, pointer, c) {
  if (!isPlainObject(obj)) {
    c.add(pointer, 'Expected object');
    return false;
  }
  checkUnknownKeys(obj, keys, pointer, c);
  checkNumberRange(obj.x, joinPointer(pointer, 'x'), c);
  checkNumberRange(obj.y, joinPointer(pointer, 'y'), c);
  const okW = checkNumberRange(obj.w, joinPointer(pointer, 'w'), c, { min: 0 });
  if (okW && obj.w <= 0) c.add(joinPointer(pointer, 'w'), 'Must be > 0');
  const okH = checkNumberRange(obj.h, joinPointer(pointer, 'h'), c, { min: 0 });
  if (okH && obj.h <= 0) c.add(joinPointer(pointer, 'h'), 'Must be > 0');
  return true;
}

export function checkLevelComplexityLimits(data) {
  const breaches = [];
  if (Array.isArray(data?.solids) && data.solids.length > LEVEL_MAX_SOLIDS) {
    breaches.push(`solids count ${data.solids.length} exceeds limit ${LEVEL_MAX_SOLIDS}`);
  }
  if (Array.isArray(data?.hazards) && data.hazards.length > LEVEL_MAX_HAZARDS) {
    breaches.push(`hazards count ${data.hazards.length} exceeds limit ${LEVEL_MAX_HAZARDS}`);
  }
  if (Array.isArray(data?.occluders)) {
    if (data.occluders.length > LEVEL_MAX_OCCLUDERS) {
      breaches.push(`occluders count ${data.occluders.length} exceeds limit ${LEVEL_MAX_OCCLUDERS}`);
    }
    for (let i = 0; i < data.occluders.length; i += 1) {
      const pts = data.occluders[i]?.points;
      if (Array.isArray(pts) && pts.length > LEVEL_MAX_OCCLUDER_POINTS) {
        breaches.push(
          `occluders[${i}].points count ${pts.length} exceeds limit ${LEVEL_MAX_OCCLUDER_POINTS}`,
        );
        break;
      }
    }
  }
  const bw = data?.bounds?.w;
  const bh = data?.bounds?.h;
  const gs = data?.gridSize;
  if (isFiniteNumber(bw) && bw > 0 && isFiniteNumber(bh) && bh > 0 && isFiniteNumber(gs) && gs > 0) {
    const cols = Math.ceil(bw / gs);
    const rows = Math.ceil(bh / gs);
    if (cols * rows > LEVEL_MAX_GRID_CELLS) {
      breaches.push(`grid size ${cols}x${rows} (${cols * rows} cells) exceeds limit ${LEVEL_MAX_GRID_CELLS}`);
    }
  }
  return breaches;
}

export function validateLevelCollision(data) {
  const c = createErrorCollector();
  if (!checkNoPollution(data, c)) return c.result();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected object');
    return c.result();
  }

  checkUnknownKeys(data, LEVEL_TOP_KEYS, '', c);

  if (data.$schema !== LEVEL_COLLISION_SCHEMA_URI) {
    c.add('/$schema', `Expected "${LEVEL_COLLISION_SCHEMA_URI}"`);
  }
  if (data.schemaVersion !== 1) {
    c.add('/schemaVersion', 'Required schemaVersion: 1');
  }

  for (const metaKey of ['levelId', 'title', 'name']) {
    if (data[metaKey] !== undefined) {
      if (!isNonEmptyString(data[metaKey]) || data[metaKey].length > 128 || containsHostPath(data[metaKey])) {
        c.add(`/${metaKey}`, 'Expected non-empty string (<= 128 chars) without host paths');
      }
    }
  }

  checkRect(data.bounds, BOUNDS_KEYS, '/bounds', c);
  checkNumberRange(data.gridSize, '/gridSize', c, { min: 4, max: 256 });

  if (!isPlainObject(data.actor)) {
    c.add('/actor', 'Required object');
  } else {
    checkUnknownKeys(data.actor, ACTOR_KEYS, '/actor', c);
    const okW = checkNumberRange(data.actor.width, '/actor/width', c, { min: 0 });
    if (okW && data.actor.width <= 0) c.add('/actor/width', 'Must be > 0');
    const okH = checkNumberRange(data.actor.height, '/actor/height', c, { min: 0 });
    if (okH && data.actor.height <= 0) c.add('/actor/height', 'Must be > 0');
    checkNumberRange(data.actor.maxJumpHeight, '/actor/maxJumpHeight', c, { min: 0 });
    checkNumberRange(data.actor.maxJumpDistance, '/actor/maxJumpDistance', c, { min: 0 });
    checkNumberRange(data.actor.maxStepHeight, '/actor/maxStepHeight', c, { min: 0 });
  }

  const checkPointArray = (arr, pointer, required) => {
    if (!Array.isArray(arr) || (required && arr.length === 0)) {
      c.add(pointer, required ? 'Required non-empty array' : 'Expected array');
      return;
    }
    const seen = new Set();
    arr.forEach((item, idx) => {
      const ptr = joinPointer(pointer, idx);
      if (!isPlainObject(item)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(item, POINT_NODE_KEYS, ptr, c);
      if (!isNonEmptyString(item.id) || containsHostPath(item.id)) {
        c.add(joinPointer(ptr, 'id'), 'Required id string without host paths');
      } else if (seen.has(item.id)) {
        c.add(joinPointer(ptr, 'id'), `Duplicate id "${item.id}"`);
      } else {
        seen.add(item.id);
      }
      checkNumberRange(item.x, joinPointer(ptr, 'x'), c);
      checkNumberRange(item.y, joinPointer(ptr, 'y'), c);
    });
  };

  checkPointArray(data.spawns, '/spawns', true);
  checkPointArray(data.goals, '/goals', true);

  if (!Array.isArray(data.solids)) {
    c.add('/solids', 'Required array');
  } else if (data.solids.length > LEVEL_MAX_SOLIDS) {
    c.add('/solids', `Exceeds complexity limit of ${LEVEL_MAX_SOLIDS} solids`);
  } else {
    const seenSolidIds = new Set();
    data.solids.forEach((s, idx) => {
      const ptr = joinPointer('/solids', idx);
      if (!checkRect(s, SOLID_KEYS, ptr, c)) return;
      if (!isNonEmptyString(s.id) || containsHostPath(s.id)) {
        c.add(joinPointer(ptr, 'id'), 'Required id string without host paths');
      } else if (seenSolidIds.has(s.id)) {
        c.add(joinPointer(ptr, 'id'), `Duplicate solid id "${s.id}"`);
      } else {
        seenSolidIds.add(s.id);
      }
      if (s.oneWay !== undefined && typeof s.oneWay !== 'boolean') {
        c.add(joinPointer(ptr, 'oneWay'), 'Expected boolean');
      }
      if (s.destructible !== undefined && typeof s.destructible !== 'boolean') {
        c.add(joinPointer(ptr, 'destructible'), 'Expected boolean');
      }
    });
  }

  if (data.hazards !== undefined) {
    if (!Array.isArray(data.hazards)) {
      c.add('/hazards', 'Expected array');
    } else if (data.hazards.length > LEVEL_MAX_HAZARDS) {
      c.add('/hazards', `Exceeds complexity limit of ${LEVEL_MAX_HAZARDS} hazards`);
    } else {
      data.hazards.forEach((h, idx) => {
        const ptr = joinPointer('/hazards', idx);
        if (!checkRect(h, HAZARD_KEYS, ptr, c)) return;
        if (!isNonEmptyString(h.id) || containsHostPath(h.id)) {
          c.add(joinPointer(ptr, 'id'), 'Required id string without host paths');
        }
      });
    }
  }

  if (data.occluders !== undefined) {
    if (!Array.isArray(data.occluders)) {
      c.add('/occluders', 'Expected array');
    } else if (data.occluders.length > LEVEL_MAX_OCCLUDERS) {
      c.add('/occluders', `Exceeds complexity limit of ${LEVEL_MAX_OCCLUDERS} occluders`);
    } else {
      data.occluders.forEach((occ, idx) => {
        const ptr = joinPointer('/occluders', idx);
        if (!isPlainObject(occ)) {
          c.add(ptr, 'Expected object');
          return;
        }
        checkUnknownKeys(occ, OCCLUDER_KEYS, ptr, c);
        if (!isNonEmptyString(occ.id) || containsHostPath(occ.id)) {
          c.add(joinPointer(ptr, 'id'), 'Required id string without host paths');
        }
        if (!Array.isArray(occ.points)) {
          c.add(joinPointer(ptr, 'points'), 'Required array of [x, y] points');
        } else if (occ.points.length > LEVEL_MAX_OCCLUDER_POINTS) {
          c.add(
            joinPointer(ptr, 'points'),
            `Exceeds complexity limit of ${LEVEL_MAX_OCCLUDER_POINTS} points`,
          );
        } else {
          occ.points.forEach((pt, pIdx) => {
            const pPtr = joinPointer(joinPointer(ptr, 'points'), pIdx);
            if (!Array.isArray(pt) || pt.length !== 2 || !isFiniteNumber(pt[0]) || !isFiniteNumber(pt[1])) {
              c.add(pPtr, 'Expected [x, y] finite number tuple');
            }
          });
        }
        if (occ.closed !== undefined && typeof occ.closed !== 'boolean') {
          c.add(joinPointer(ptr, 'closed'), 'Expected boolean');
        }
        if (occ.linkedSolid !== undefined && occ.linkedSolid !== null) {
          if (!isNonEmptyString(occ.linkedSolid) || containsHostPath(occ.linkedSolid)) {
            c.add(joinPointer(ptr, 'linkedSolid'), 'Expected non-empty solid id without host paths');
          }
        }
      });
    }
  }

  if (data.mechanisms !== undefined) {
    if (!Array.isArray(data.mechanisms)) {
      c.add('/mechanisms', 'Expected array of objects');
    } else {
      data.mechanisms.forEach((m, idx) => {
        if (!isPlainObject(m)) c.add(joinPointer('/mechanisms', idx), 'Expected object');
      });
    }
  }

  if (data.meta !== undefined && !isPlainObject(data.meta)) {
    c.add('/meta', 'Expected object');
  }

  if (
    isPlainObject(data.bounds) &&
    isFiniteNumber(data.bounds.w) &&
    data.bounds.w > 0 &&
    isFiniteNumber(data.bounds.h) &&
    data.bounds.h > 0 &&
    isFiniteNumber(data.gridSize) &&
    data.gridSize > 0
  ) {
    const cols = Math.ceil(data.bounds.w / data.gridSize);
    const rows = Math.ceil(data.bounds.h / data.gridSize);
    if (cols * rows > LEVEL_MAX_GRID_CELLS) {
      c.add('/gridSize', `Grid ${cols}x${rows} (${cols * rows} cells) exceeds limit ${LEVEL_MAX_GRID_CELLS}`);
    }
  }

  return c.result();
}

export function validateLevelLintReport(data) {
  const c = createErrorCollector();
  if (!checkNoPollution(data, c)) return c.result();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected object');
    return c.result();
  }

  checkUnknownKeys(data, REPORT_TOP_KEYS, '', c);

  if (data.$schema !== LEVEL_LINT_REPORT_SCHEMA_URI) {
    c.add('/$schema', `Expected "${LEVEL_LINT_REPORT_SCHEMA_URI}"`);
  }
  if (data.schemaVersion !== 1) {
    c.add('/schemaVersion', 'Required schemaVersion: 1');
  }
  if (typeof data.ok !== 'boolean') {
    c.add('/ok', 'Expected boolean');
  }
  if (!isSafeRelativePath(data.inputFile) || containsHostPath(data.inputFile)) {
    c.add('/inputFile', 'Expected safe relative path/basename without host paths');
  }
  if (data.inputMode !== 'json' && data.inputMode !== 'tscn') {
    c.add('/inputMode', 'Expected "json" or "tscn"');
  }

  if (!isPlainObject(data.grid)) {
    c.add('/grid', 'Required object');
  } else {
    checkUnknownKeys(data.grid, REPORT_GRID_KEYS, '/grid', c);
    checkNumberRange(data.grid.cols, '/grid/cols', c, { min: 1, integer: true });
    checkNumberRange(data.grid.rows, '/grid/rows', c, { min: 1, integer: true });
    checkNumberRange(data.grid.gridSize, '/grid/gridSize', c, { min: 4, max: 256 });
    checkNumberRange(data.grid.standableNodesStatic, '/grid/standableNodesStatic', c, { min: 0, integer: true });
    checkNumberRange(data.grid.standableNodesPass2, '/grid/standableNodesPass2', c, { min: 0, integer: true });
  }

  if (!isPlainObject(data.counts)) {
    c.add('/counts', 'Required object');
  } else {
    checkUnknownKeys(data.counts, REPORT_COUNTS_KEYS, '/counts', c);
    for (const k of REPORT_COUNTS_KEYS) {
      checkNumberRange(data.counts[k], joinPointer('/counts', k), c, { min: 0, integer: true });
    }
  }

  if (!Array.isArray(data.goalStatus)) {
    c.add('/goalStatus', 'Required array');
  } else {
    data.goalStatus.forEach((g, idx) => {
      const ptr = joinPointer('/goalStatus', idx);
      if (!isPlainObject(g)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(g, GOAL_STATUS_KEYS, ptr, c);
      if (!isNonEmptyString(g.id) || containsHostPath(g.id)) {
        c.add(joinPointer(ptr, 'id'), 'Required id string without host paths');
      }
      if (!ALLOWED_GOAL_STATUSES.has(g.status)) {
        c.add(joinPointer(ptr, 'status'), 'Expected "static", "destructible", or "unreachable"');
      }
    });
  }

  if (!Array.isArray(data.softlockPockets)) {
    c.add('/softlockPockets', 'Required array');
  } else {
    data.softlockPockets.forEach((p, idx) => {
      const ptr = joinPointer('/softlockPockets', idx);
      if (!isPlainObject(p)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(p, POCKET_KEYS, ptr, c);
      checkNumberRange(p.x, joinPointer(ptr, 'x'), c);
      checkNumberRange(p.y, joinPointer(ptr, 'y'), c);
      checkNumberRange(p.count, joinPointer(ptr, 'count'), c, { min: 1, integer: true });
    });
  }

  if (!Array.isArray(data.boundaryLeaks)) {
    c.add('/boundaryLeaks', 'Required array');
  } else {
    data.boundaryLeaks.forEach((l, idx) => {
      const ptr = joinPointer('/boundaryLeaks', idx);
      if (!isPlainObject(l)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(l, LEAK_KEYS, ptr, c);
      checkNumberRange(l.x, joinPointer(ptr, 'x'), c);
      checkNumberRange(l.y, joinPointer(ptr, 'y'), c);
      if (!ALLOWED_LEAK_DIRS.has(l.direction)) {
        c.add(joinPointer(ptr, 'direction'), 'Expected "left", "right", or "bottom"');
      }
    });
  }

  if (!Array.isArray(data.findings)) {
    c.add('/findings', 'Required array');
  } else {
    data.findings.forEach((f, idx) => {
      const ptr = joinPointer('/findings', idx);
      if (!isPlainObject(f)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(f, FINDING_KEYS, ptr, c);
      if (!isNonEmptyString(f.code) || containsHostPath(f.code)) {
        c.add(joinPointer(ptr, 'code'), 'Required code without host paths');
      }
      if (!ALLOWED_SEVERITIES.has(f.severity)) {
        c.add(joinPointer(ptr, 'severity'), 'Expected "error" or "warning"');
      }
      if (!isNonEmptyString(f.message) || containsHostPath(f.message)) {
        c.add(joinPointer(ptr, 'message'), 'Required message without host paths');
      }
      if (f.id !== undefined && (!isNonEmptyString(f.id) || containsHostPath(f.id))) {
        c.add(joinPointer(ptr, 'id'), 'Expected id without host paths');
      }
      if (f.x !== undefined) checkNumberRange(f.x, joinPointer(ptr, 'x'), c);
      if (f.y !== undefined) checkNumberRange(f.y, joinPointer(ptr, 'y'), c);
    });
  }

  if (data.createdAt !== undefined && (typeof data.createdAt !== 'string' || !ISO_DATE_RE.test(data.createdAt))) {
    c.add('/createdAt', 'Expected ISO-8601 UTC timestamp');
  }

  return c.result();
}
