import fs from 'node:fs';
import path from 'node:path';
import {
  assertNoNullByte,
  MAX_JSON_BYTES,
  Pilot2DError,
  readJsonFileSafe,
  resolveContainedPath,
  writeFileContained,
} from '../security/safe-io.mjs';
import {
  checkLevelComplexityLimits,
  LEVEL_COLLISION_SCHEMA_URI,
  LEVEL_LINT_REPORT_SCHEMA_URI,
  LEVEL_MAX_GRID_CELLS,
  validateLevelCollision,
  validateLevelLintReport,
} from '../schema/level-collision.mjs';

const EPS = 1e-4;
const MAX_STANDABLE_NODES = LEVEL_MAX_GRID_CELLS;

function rectsOverlap(ax0, ay0, ax1, ay1, bx0, by0, bx1, by1) {
  return ax0 < bx1 - EPS && ax1 > bx0 + EPS && ay0 < by1 - EPS && ay1 > by0 + EPS;
}

function actorBoxAt(cx, footY, actor) {
  const hw = actor.width * 0.5;
  return [cx - hw, footY - actor.height, cx + hw, footY];
}

function boxInsideBounds(box, bounds) {
  return (
    box[0] >= bounds.x - EPS &&
    box[2] <= bounds.x + bounds.w + EPS &&
    box[1] >= bounds.y - EPS &&
    box[3] <= bounds.y + bounds.h + EPS
  );
}

function boxHitsAny(box, rects) {
  const [ax0, ay0, ax1, ay1] = box;
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    if (rectsOverlap(ax0, ay0, ax1, ay1, r.x, r.y, r.x + r.w, r.y + r.h)) {
      return r;
    }
  }
  return null;
}

function createRectSpatialIndex(rects, boundsX, bucketSize) {
  const safeBucket = Math.max(16, bucketSize);
  const byBucket = new Map();
  const seenStamp = new Int32Array(rects.length);
  let stamp = 0;

  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    const b0 = Math.floor((r.x - boundsX) / safeBucket);
    const b1 = Math.floor((r.x + r.w - boundsX) / safeBucket);
    for (let b = b0; b <= b1; b += 1) {
      let arr = byBucket.get(b);
      if (!arr) {
        arr = [];
        byBucket.set(b, arr);
      }
      arr.push(i);
    }
  }

  return (box) => {
    if (rects.length === 0) return false;
    const [ax0, ay0, ax1, ay1] = box;
    const b0 = Math.floor((ax0 - boundsX) / safeBucket);
    const b1 = Math.floor((ax1 - boundsX) / safeBucket);
    stamp += 1;
    if (stamp > 0x70000000) {
      seenStamp.fill(0);
      stamp = 1;
    }
    for (let b = b0; b <= b1; b += 1) {
      const arr = byBucket.get(b);
      if (!arr) continue;
      for (let k = 0; k < arr.length; k += 1) {
        const idx = arr[k];
        if (seenStamp[idx] === stamp) continue;
        seenStamp[idx] = stamp;
        const r = rects[idx];
        if (rectsOverlap(ax0, ay0, ax1, ay1, r.x, r.y, r.x + r.w, r.y + r.h)) {
          return true;
        }
      }
    }
    return false;
  };
}

function polygonSignedArea(points) {
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

function orient2d(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function onSegment(ax, ay, bx, by, px, py) {
  return (
    px >= Math.min(ax, bx) - EPS &&
    px <= Math.max(ax, bx) + EPS &&
    py >= Math.min(ay, by) - EPS &&
    py <= Math.max(ay, by) + EPS
  );
}

function segmentsIntersect(a, b, c, d) {
  const [ax, ay] = a;
  const [bx, by] = b;
  const [cx, cy] = c;
  const [dx, dy] = d;
  const o1 = orient2d(ax, ay, bx, by, cx, cy);
  const o2 = orient2d(ax, ay, bx, by, dx, dy);
  const o3 = orient2d(cx, cy, dx, dy, ax, ay);
  const o4 = orient2d(cx, cy, dx, dy, bx, by);

  if (((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) && ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))) {
    return true;
  }
  if (Math.abs(o1) <= EPS && onSegment(ax, ay, bx, by, cx, cy)) return true;
  if (Math.abs(o2) <= EPS && onSegment(ax, ay, bx, by, dx, dy)) return true;
  if (Math.abs(o3) <= EPS && onSegment(cx, cy, dx, dy, ax, ay)) return true;
  if (Math.abs(o4) <= EPS && onSegment(cx, cy, dx, dy, bx, by)) return true;
  return false;
}

function validateOccluders(occluders, solidIds, findings) {
  if (!Array.isArray(occluders)) return;
  for (const occ of occluders) {
    const pts = occ.points ?? [];
    if (occ.linkedSolid !== undefined && occ.linkedSolid !== null && !solidIds.has(occ.linkedSolid)) {
      findings.push({
        code: 'LEVEL_OCCLUDER_DANGLING_LINK',
        severity: 'error',
        id: occ.id,
        message: `Occluder "${occ.id}" references missing linkedSolid "${occ.linkedSolid}"`,
      });
    }

    if (occ.closed === false || pts.length < 3) {
      findings.push({
        code: 'LEVEL_OCCLUDER_OPEN',
        severity: 'error',
        id: occ.id,
        message: `Occluder "${occ.id}" must be closed with at least 3 vertices (closed=${occ.closed !== false}, points=${pts.length})`,
      });
      continue;
    }

    // Remove redundant closing point matching first point for geometry checks if present
    const ring = pts.length > 3 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) <= 1e-6
      ? pts.slice(0, -1)
      : pts;

    let hasDupConsecutive = false;
    for (let i = 0; i < ring.length; i += 1) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) <= 1e-6) {
        hasDupConsecutive = true;
        break;
      }
    }
    const absArea = Math.abs(polygonSignedArea(ring));
    if (hasDupConsecutive || absArea <= 1e-3) {
      findings.push({
        code: 'LEVEL_OCCLUDER_DEGENERATE',
        severity: 'error',
        id: occ.id,
        message: `Occluder "${occ.id}" is degenerate (area=${absArea.toFixed(6)}, duplicateConsecutive=${hasDupConsecutive})`,
      });
    }

    let selfIntersects = false;
    const n = ring.length;
    for (let i = 0; i < n && !selfIntersects; i += 1) {
      const a1 = ring[i];
      const a2 = ring[(i + 1) % n];
      for (let j = i + 2; j < n; j += 1) {
        if (i === 0 && j === n - 1) continue; // adjacent wrap-around edges
        const b1 = ring[j];
        const b2 = ring[(j + 1) % n];
        if (segmentsIntersect(a1, a2, b1, b2)) {
          selfIntersects = true;
          break;
        }
      }
    }
    if (selfIntersects) {
      findings.push({
        code: 'LEVEL_OCCLUDER_SELF_INTERSECT',
        severity: 'error',
        id: occ.id,
        message: `Occluder "${occ.id}" has self-intersecting edges`,
      });
    }
  }
}

function buildPassGraph(level, { destructiblePassable }) {
  const { bounds, gridSize, actor, solids, hazards = [] } = level;
  const cols = Math.ceil(bounds.w / gridSize);
  const rows = Math.ceil(bounds.h / gridSize);

  const blockingSolids = [];
  const supportSolids = [];
  for (let i = 0; i < solids.length; i += 1) {
    const s = solids[i];
    if (destructiblePassable && s.destructible === true) continue;
    supportSolids.push(s);
    if (s.oneWay !== true) blockingSolids.push(s);
  }

  const blockingHits = createRectSpatialIndex(blockingSolids, bounds.x, gridSize * 2);
  const hazardHits = createRectSpatialIndex(hazards, bounds.x, gridSize * 2);

  // Build standable nodes keyed per column `gx`
  const nodes = [];
  const byCol = Array.from({ length: cols }, () => []);
  const seenKey = new Set();

  for (let sIdx = 0; sIdx < supportSolids.length; sIdx += 1) {
    const s = supportSolids[sIdx];
    const footY = s.y;
    if (footY < bounds.y - EPS || footY > bounds.y + bounds.h + EPS) continue;
    const gxStart = Math.max(0, Math.floor((s.x - bounds.x) / gridSize));
    const gxEnd = Math.min(cols - 1, Math.floor((s.x + s.w - EPS - bounds.x) / gridSize));
    const yKey = Math.round(footY * 10);

    for (let gx = gxStart; gx <= gxEnd; gx += 1) {
      const cx = bounds.x + (gx + 0.5) * gridSize;
      if (cx < s.x - EPS || cx > s.x + s.w + EPS) continue;
      const box = actorBoxAt(cx, footY, actor);
      if (!boxInsideBounds(box, bounds)) continue;
      if (blockingHits(box)) continue;
      if (hazardHits(box)) continue;
      const k = `${gx}:${yKey}`;
      if (seenKey.has(k)) continue;
      if (nodes.length >= MAX_STANDABLE_NODES) {
        throw new Pilot2DError(
          `Standable graph exceeded node cap (${MAX_STANDABLE_NODES})`,
          2,
          'LEVEL_COMPLEXITY_LIMIT',
        );
      }
      seenKey.add(k);
      const id = nodes.length;
      const node = { id, gx, cx, footY };
      nodes.push(node);
      byCol[gx].push(node);
    }
  }

  const adj = Array.from({ length: nodes.length }, () => []);
  const revAdj = Array.from({ length: nodes.length }, () => []);
  const edgeSeen = new Set();
  const addEdge = (u, v) => {
    if (u === v) return;
    const ek = u * 1_000_003 + v;
    if (edgeSeen.has(ek)) return;
    edgeSeen.add(ek);
    adj[u].push(v);
    revAdj[v].push(u);
  };

  // Find landing node directly below (cx, startFootY)
  const findDropTarget = (colIdx, cx, startFootY) => {
    let bestSolidY = Number.POSITIVE_INFINITY;
    let bestNode = null;
    const colNodes = byCol[colIdx];
    for (let i = 0; i < colNodes.length; i += 1) {
      const cand = colNodes[i];
      if (cand.footY >= startFootY - EPS && cand.footY < bestSolidY) {
        bestSolidY = cand.footY;
        bestNode = cand;
      }
    }

    // Check if an active blocking solid blocks the fall before bestSolidY
    const hw = actor.width * 0.5;
    const fallEndY = Number.isFinite(bestSolidY) ? bestSolidY : bounds.y + bounds.h;
    const fallBox = [cx - hw, startFootY - actor.height, cx + hw, fallEndY];
    if (hazardHits(fallBox)) {
      return { type: 'hazard' };
    }
    if (bestNode) {
      // Ensure column fall path is clear of blocking solids above landing surface
      if (!blockingHits(fallBox)) {
        return { type: 'node', node: bestNode };
      }
      return { type: 'blocked' };
    }
    // Check if any solid supports under the actor's center-of-mass drop line even without a standable node
    const dropLineBox = [cx - 1, startFootY, cx + 1, bounds.y + bounds.h];
    if (boxHitsAny(dropLineBox, supportSolids) !== null) {
      return { type: 'blocked' };
    }
    return { type: 'leak' };
  };

  const canMoveSide = (u, dir) => {
    const nx = u.gx + dir;
    const hw = actor.width * 0.5;
    const ncx = bounds.x + (nx + 0.5) * gridSize;
    const exitsLeft = dir < 0 && (nx < 0 || ncx - hw < bounds.x - EPS);
    const exitsRight = dir > 0 && (nx >= cols || ncx + hw > bounds.x + bounds.w + EPS);
    if (exitsLeft || exitsRight) {
      // Boundary check: is there a blocking solid wall preventing exiting bounds horizontally?
      const exitBox = dir < 0
        ? [bounds.x - hw, u.footY - actor.height, u.cx, u.footY]
        : [u.cx, u.footY - actor.height, bounds.x + bounds.w + hw, u.footY];
      const wall = blockingHits(exitBox);
      return !wall
        ? { type: 'leak', direction: dir < 0 ? 'left' : 'right', x: u.cx, y: u.footY }
        : { type: 'blocked' };
    }
    // Check step-up first (<= maxStepHeight)
    const stepCandidates = byCol[nx];
    for (let i = 0; i < stepCandidates.length; i += 1) {
      const v = stepCandidates[i];
      const rise = u.footY - v.footY;
      if (rise > EPS && rise <= actor.maxStepHeight + EPS) {
        const swept = [
          Math.min(u.cx, v.cx) - hw,
          v.footY - actor.height,
          Math.max(u.cx, v.cx) + hw,
          v.footY,
        ];
        if (!blockingHits(swept) && !hazardHits(swept)) {
          addEdge(u.id, v.id);
        }
      }
    }

    // Check walking horizontally at current footY and dropping down
    const horizBox = [
      Math.min(u.cx, ncx) - hw,
      u.footY - actor.height,
      Math.max(u.cx, ncx) + hw,
      u.footY,
    ];
    if (blockingHits(horizBox)) {
      return { type: 'blocked' };
    }
    if (hazardHits(horizBox)) {
      return { type: 'hazard' };
    }
    const drop = findDropTarget(nx, ncx, u.footY);
    if (drop.type === 'node') {
      addEdge(u.id, drop.node.id);
      return { type: 'ok' };
    }
    if (drop.type === 'leak') {
      return { type: 'leak', direction: 'bottom', x: ncx, y: bounds.y + bounds.h };
    }
    return { type: drop.type };
  };

  // Sample exact ballistic jump arc clearance (ascending ignores oneWay)
  // Uses dense step resolution so thin walls (<= gridSize) cannot be tunneled through.
  const isJumpArcClear = (u, v) => {
    const dx = Math.abs(v.cx - u.cx);
    if (dx > actor.maxJumpDistance + EPS) return false;
    const rise = u.footY - v.footY;
    if (rise > actor.maxJumpHeight + EPS) return false;
    if (actor.maxJumpHeight <= 0 && rise > actor.maxStepHeight + EPS) return false;

    const minY = Math.min(u.footY, v.footY);
    let apexY;
    if (rise > 0) {
      const extraHeadroom = Math.min(gridSize * 0.5, Math.max(0, actor.maxJumpHeight - rise));
      apexY = Math.max(bounds.y + actor.height, minY - extraHeadroom);
      if (u.footY - apexY > actor.maxJumpHeight + EPS) {
        apexY = u.footY - actor.maxJumpHeight;
      }
    } else {
      const hop = Math.min(actor.maxJumpHeight, Math.max(gridSize * 0.5, actor.maxJumpHeight * 0.4));
      apexY = Math.max(bounds.y + actor.height, u.footY - hop);
    }

    const h1 = Math.max(0, u.footY - apexY);
    const h2 = Math.max(0, v.footY - apexY);
    const s1 = Math.sqrt(h1);
    const s2 = Math.sqrt(h2);
    const tApex = s1 + s2 > EPS ? s1 / (s1 + s2) : 0.5;
    const arcLen = dx + h1 + h2;
    const stepSize = Math.max(2, Math.min(gridSize * 0.5, actor.width * 0.5, actor.height * 0.5));
    const steps = Math.min(512, Math.max(6, Math.ceil(arcLen / stepSize)));

    for (let k = 1; k < steps; k += 1) {
      const t = k / steps;
      const px = u.cx + (v.cx - u.cx) * t;
      let py;
      if (t <= tApex && tApex > EPS) {
        const p = t / tApex;
        py = apexY + h1 * (1 - p) * (1 - p);
      } else {
        const denom = Math.max(EPS, 1 - tApex);
        const p = (t - tApex) / denom;
        py = apexY + h2 * p * p;
      }
      const box = actorBoxAt(px, py, actor);
      if (!boxInsideBounds(box, bounds)) return false;
      if (blockingHits(box)) return false;
      if (hazardHits(box)) return false;
    }
    return true;
  };

  const nodeLeaks = Array.from({ length: nodes.length }, () => []);
  const maxJumpCols = Math.ceil((actor.maxJumpDistance + gridSize) / gridSize);
  // Sort column buckets by footY once for fast vertical range pruning
  for (let gx = 0; gx < cols; gx += 1) {
    if (byCol[gx].length > 1) {
      byCol[gx].sort((a, b) => a.footY - b.footY);
    }
  }

  // Eagerly build all cheap O(N) walk / step-up / drop edges.
  // Sound jump edges are expanded lazily in two-tier BFS (skipping already-visited targets
  // with NO lossy candidate cap!).
  for (let i = 0; i < nodes.length; i += 1) {
    const u = nodes[i];
    const leftRes = canMoveSide(u, -1);
    if (leftRes.type === 'leak') {
      nodeLeaks[u.id].push({ x: leftRes.x, y: leftRes.y, direction: leftRes.direction });
    }
    const rightRes = canMoveSide(u, 1);
    if (rightRes.type === 'leak') {
      nodeLeaks[u.id].push({ x: rightRes.x, y: rightRes.y, direction: rightRes.direction });
    }
  }

  return {
    cols,
    rows,
    nodes,
    byCol,
    adj,
    revAdj,
    nodeLeaks,
    blockingSolids,
    supportSolids,
    maxJumpCols,
    maxJumpDistance: actor.maxJumpDistance,
    maxJumpHeight: actor.maxJumpHeight,
    isJumpArcClear,
    addEdge,
  };
}

function snapPointToNodes(pt, graph, level) {
  const { bounds, gridSize, actor, hazards = [] } = level;
  const colRaw = Math.floor((pt.x - bounds.x) / gridSize);
  if (colRaw < 0 || colRaw >= graph.cols) return [];

  // Prefer nodes directly at or below pt.y within the same column (simulating spawn/goal drop to floor)
  const searchCols = [colRaw];
  if (colRaw > 0) searchCols.push(colRaw - 1);
  if (colRaw + 1 < graph.cols) searchCols.push(colRaw + 1);

  const exact = [];
  for (const col of searchCols) {
    const colNodes = graph.byCol[col];
    for (const n of colNodes) {
      if (Math.abs(n.cx - pt.x) <= gridSize && Math.abs(n.footY - pt.y) <= gridSize * 0.75) {
        exact.push(n.id);
      }
    }
  }
  if (exact.length > 0) return exact;

  // Otherwise drop straight down along pt.x to the nearest supporting surface
  let best = null;
  let bestDy = Number.POSITIVE_INFINITY;
  for (const n of graph.byCol[colRaw]) {
    if (n.footY >= pt.y - EPS) {
      const dy = n.footY - pt.y;
      if (dy < bestDy) {
        const hw = actor.width * 0.5;
        const dropBox = [pt.x - hw, pt.y - actor.height, pt.x + hw, n.footY];
        if (boxHitsAny(dropBox, graph.blockingSolids) === null && boxHitsAny(dropBox, hazards) === null) {
          bestDy = dy;
          best = n;
        }
      }
    }
  }
  return best ? [best.id] : [];
}

/**
 * Two-tier sound BFS with lazy on-demand jump-arc expansion.
 * Drains all cheap walk/step/drop edges first, then tests jump arcs strictly to
 * unvisited targets with NO arbitrary candidate truncation cap.
 */
function runSoundJumpBfs(startIds, graph, { reverse = false } = {}) {
  const { cols, nodes, byCol, maxJumpCols, maxJumpDistance, maxJumpHeight, isJumpArcClear, addEdge } = graph;
  const baseAdj = reverse ? graph.revAdj : graph.adj;
  const visited = new Set();
  const walkQueue = [];
  const jumpQueue = [];

  const enqueue = (id) => {
    if (!visited.has(id)) {
      visited.add(id);
      walkQueue.push(id);
      jumpQueue.push(id);
    }
  };
  for (const id of startIds) enqueue(id);

  let walkHead = 0;
  let jumpHead = 0;
  const canJump = maxJumpDistance > 0 || maxJumpHeight > 0;

  while (walkHead < walkQueue.length || jumpHead < jumpQueue.length) {
    // Tier 1: flood ALL reachable walk/step/drop edges first before tracing any jump arc.
    while (walkHead < walkQueue.length) {
      const uId = walkQueue[walkHead++];
      const nexts = baseAdj[uId];
      for (let i = 0; i < nexts.length; i += 1) {
        enqueue(nexts[i]);
      }
    }

    if (!canJump || jumpHead >= jumpQueue.length) continue;

    // Tier 2: expand exact jump arcs from one node strictly to currently UNVISITED targets.
    const u = nodes[jumpQueue[jumpHead++]];
    const gxMin = Math.max(0, u.gx - maxJumpCols);
    const gxMax = Math.min(cols - 1, u.gx + maxJumpCols);
    const minTargetFootY = u.footY - maxJumpHeight - EPS;
    const maxSourceFootY = u.footY + maxJumpHeight + EPS;

    for (let gx = gxMin; gx <= gxMax; gx += 1) {
      const colNodes = byCol[gx];
      for (let j = 0; j < colNodes.length; j += 1) {
        const v = colNodes[j];
        if (reverse) {
          if (v.footY > maxSourceFootY) break;
        } else if (v.footY < minTargetFootY) {
          continue;
        }
        if (visited.has(v.id)) continue;
        if (Math.abs(v.cx - u.cx) > maxJumpDistance + EPS) continue;
        const ok = reverse ? isJumpArcClear(v, u) : isJumpArcClear(u, v);
        if (ok) {
          if (reverse) addEdge(v.id, u.id);
          else addEdge(u.id, v.id);
          enqueue(v.id);
          // Immediately flood walk/step/drop edges from the newly discovered island
          // so remaining jump checks skip its entire connected walk segment!
          while (walkHead < walkQueue.length) {
            const wId = walkQueue[walkHead++];
            const nexts = baseAdj[wId];
            for (let i = 0; i < nexts.length; i += 1) {
              enqueue(nexts[i]);
            }
          }
        }
      }
    }
  }
  return visited;
}

/**
 * Pure-Node static collision, reachability (static vs destructible BFS), softlock,
 * boundary-leak, and occluder polygon auditor for `pilot2d://schemas/level-collision/v1`.
 */
export function lintLevelCollision(level, { inputFile = 'level.json', inputMode = 'json' } = {}) {
  const complexityBreaches = checkLevelComplexityLimits(level);
  if (complexityBreaches.length > 0) {
    throw new Pilot2DError(
      `Level complexity limit exceeded: ${complexityBreaches.join('; ')}`,
      2,
      'LEVEL_COMPLEXITY_LIMIT',
    );
  }

  const schemaRes = validateLevelCollision(level);
  if (!schemaRes.ok) {
    const err = new Pilot2DError(
      `Invalid level-collision/v1 document (${schemaRes.errors.length} error(s))`,
      1,
      'VALIDATION_ERROR',
    );
    err.validationErrors = schemaRes.errors;
    throw err;
  }

  const findings = [];
  const { bounds, gridSize, actor, spawns, goals, solids, hazards = [], occluders = [] } = level;
  const staticBlockingSolids = solids.filter((s) => s.oneWay !== true);
  const solidIds = new Set(solids.map((s) => s.id));

  // 1. Spawn & Goal bounds / embedding checks
  const validatePlacement = (items, kind) => {
    for (const item of items) {
      const box = actorBoxAt(item.x, item.y, actor);
      if (!boxInsideBounds(box, bounds)) {
        findings.push({
          code: 'LEVEL_OUT_OF_BOUNDS',
          severity: 'error',
          id: item.id,
          x: item.x,
          y: item.y,
          message: `${kind} "${item.id}" actor bounds lie outside level bounds`,
        });
      }
      const hit = boxHitsAny(box, staticBlockingSolids);
      if (hit !== null) {
        findings.push({
          code: 'LEVEL_EMBEDDED_IN_SOLID',
          severity: 'error',
          id: item.id,
          x: item.x,
          y: item.y,
          message: `${kind} "${item.id}" actor AABB overlaps solid "${hit.id}"`,
        });
      }
    }
  };
  validatePlacement(spawns, 'Spawn');
  validatePlacement(goals, 'Goal');

  // 2. Occluder polygon checks
  validateOccluders(occluders, solidIds, findings);

  // 3. Two-pass BFS graph construction
  const graphStatic = buildPassGraph(level, { destructiblePassable: false });
  const graphPass2 = buildPassGraph(level, { destructiblePassable: true });

  const spawnNodesStatic = spawns.flatMap((sp) => snapPointToNodes(sp, graphStatic, level));
  const spawnNodesPass2 = spawns.flatMap((sp) => snapPointToNodes(sp, graphPass2, level));

  const reachedStatic = runSoundJumpBfs(spawnNodesStatic, graphStatic, { reverse: false });
  const reachedPass2 = runSoundJumpBfs(spawnNodesPass2, graphPass2, { reverse: false });

  // 4. Classify goals
  const goalStatus = [];
  const goalNodesPass2 = [];
  for (const goal of goals) {
    const gStatic = snapPointToNodes(goal, graphStatic, level);
    const gPass2 = snapPointToNodes(goal, graphPass2, level);
    goalNodesPass2.push(...gPass2);

    const staticOk = gStatic.some((id) => reachedStatic.has(id));
    const pass2Ok = gPass2.some((id) => reachedPass2.has(id));

    if (staticOk) {
      goalStatus.push({ id: goal.id, status: 'static' });
    } else if (pass2Ok) {
      goalStatus.push({ id: goal.id, status: 'destructible' });
    } else {
      goalStatus.push({ id: goal.id, status: 'unreachable' });
      findings.push({
        code: 'LEVEL_GOAL_UNREACHABLE',
        severity: 'error',
        id: goal.id,
        x: goal.x,
        y: goal.y,
        message: `Goal "${goal.id}" is unreachable from all spawns in both static and destructible-cleared passes`,
      });
    }
  }

  // 5. Boundary leaks from reachable Pass-2 nodes
  const leakSeen = new Set();
  const boundaryLeaks = [];
  for (const nodeId of reachedPass2) {
    for (const leak of graphPass2.nodeLeaks[nodeId]) {
      const bucket = `${leak.direction}:${Math.round(leak.x / gridSize)}:${Math.round(leak.y / gridSize)}`;
      if (leakSeen.has(bucket)) continue;
      leakSeen.add(bucket);
      const entry = {
        x: Number(leak.x.toFixed(1)),
        y: Number(leak.y.toFixed(1)),
        direction: leak.direction,
      };
      boundaryLeaks.push(entry);
      findings.push({
        code: 'LEVEL_BOUNDARY_LEAK',
        severity: 'error',
        x: entry.x,
        y: entry.y,
        message: `Reachable path leaks outside ${entry.direction} level boundary near (${entry.x}, ${entry.y})`,
      });
    }
  }

  // 6. Softlock pocket detection in Pass-2 (reachable from spawn, cannot reach ANY goal OR spawn)
  const escapeSeeds = new Set([...spawnNodesPass2, ...goalNodesPass2]);
  const canEscape = runSoundJumpBfs(escapeSeeds, graphPass2, { reverse: true });
  const trappedSet = new Set();
  for (const nodeId of reachedPass2) {
    if (!canEscape.has(nodeId)) {
      trappedSet.add(nodeId);
    }
  }

  const softlockPockets = [];
  const grouped = new Set();
  for (const seedId of trappedSet) {
    if (grouped.has(seedId)) continue;
    const comp = [];
    const queue = [seedId];
    grouped.add(seedId);
    let head = 0;
    while (head < queue.length) {
      const u = queue[head++];
      comp.push(u);
      for (const v of graphPass2.adj[u]) {
        if (trappedSet.has(v) && !grouped.has(v)) {
          grouped.add(v);
          queue.push(v);
        }
      }
      for (const v of graphPass2.revAdj[u]) {
        if (trappedSet.has(v) && !grouped.has(v)) {
          grouped.add(v);
          queue.push(v);
        }
      }
    }
    const anchor = graphPass2.nodes[comp[0]];
    const pocket = {
      x: Number(anchor.cx.toFixed(1)),
      y: Number(anchor.footY.toFixed(1)),
      count: comp.length,
    };
    softlockPockets.push(pocket);
    findings.push({
      code: 'LEVEL_SOFTLOCK_POCKET',
      severity: 'error',
      x: pocket.x,
      y: pocket.y,
      message: `Softlock pocket of ${pocket.count} standable node(s) near (${pocket.x}, ${pocket.y}) can reach neither any goal nor any spawn`,
    });
  }

  const errorCount = findings.filter((f) => f.severity === 'error').length;
  const warningCount = findings.filter((f) => f.severity === 'warning').length;
  const safeInputFile = path.basename(String(inputFile || 'level.json')).replaceAll('\\', '/');

  const report = {
    $schema: LEVEL_LINT_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    ok: errorCount === 0,
    inputFile: safeInputFile,
    inputMode,
    grid: {
      cols: graphPass2.cols,
      rows: graphPass2.rows,
      gridSize,
      standableNodesStatic: graphStatic.nodes.length,
      standableNodesPass2: graphPass2.nodes.length,
    },
    counts: {
      spawns: spawns.length,
      goals: goals.length,
      solids: solids.length,
      hazards: hazards.length,
      occluders: occluders.length,
      errors: errorCount,
      warnings: warningCount,
    },
    goalStatus,
    softlockPockets,
    boundaryLeaks,
    findings,
    createdAt: new Date().toISOString(),
  };

  const repCheck = validateLevelLintReport(report);
  if (!repCheck.ok) {
    throw new Pilot2DError(
      `Generated level-lint-report failed schema validation: ${repCheck.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'LEVEL_REPORT_INVALID',
    );
  }

  return {
    ok: report.ok,
    exitCode: report.ok ? 0 : 1,
    report,
  };
}

function parseVector2(line) {
  const m = line.match(/Vector2\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/);
  if (!m) return null;
  return [Number.parseFloat(m[1]), Number.parseFloat(m[2])];
}

function parseSubResourceRef(line) {
  const m = line.match(/SubResource\(\s*"([^"]+)"\s*\)/);
  return m ? m[1] : null;
}

function parseHeaderAttr(header, key) {
  const marker = `${key}="`;
  const idx = header.indexOf(marker);
  if (idx === -1) return null;
  const end = header.indexOf('"', idx + marker.length);
  if (end === -1) return null;
  return header.slice(idx + marker.length, end);
}

/**
 * Pure-Node safe line parser extracting `level-collision/v1` JSON from a Godot 4 `.tscn` scene.
 */
export function extractLevelFromTscn(tscnPath, { actor = null, gridSize = 16 } = {}) {
  assertNoNullByte(tscnPath, '--from-tscn');
  const resolved = path.resolve(tscnPath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Pilot2DError('Scene file not found for --from-tscn', 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect --from-tscn: ${err.message}`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError('Path containment violation: refusing symlink for --from-tscn', 2, 'SYMLINK_ESCAPE');
  }
  if (!stat.isFile()) {
    throw new Pilot2DError('Expected regular .tscn file for --from-tscn', 2, 'NOT_FILE');
  }
  if (stat.size > MAX_JSON_BYTES) {
    throw new Pilot2DError(
      `Scene file exceeds ${MAX_JSON_BYTES} byte limit`,
      2,
      'LEVEL_COMPLEXITY_LIMIT',
    );
  }

  const text = fs.readFileSync(resolved, 'utf8');
  const lines = text.split(/\r?\n/);

  const rectShapes = new Map();
  const occPolys = new Map();
  const nodes = [];

  let section = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';')) continue;
    if (line.startsWith('[')) {
      if (line.startsWith('[sub_resource ')) {
        const type = parseHeaderAttr(line, 'type');
        const id = parseHeaderAttr(line, 'id');
        section = { kind: 'sub', type, id };
        if (type === 'RectangleShape2D' && id) {
          rectShapes.set(id, { w: 0, h: 0 });
        } else if (type === 'OccluderPolygon2D' && id) {
          occPolys.set(id, { points: [], closed: true });
        }
      } else if (line.startsWith('[node ')) {
        const name = parseHeaderAttr(line, 'name') ?? 'node';
        const type = parseHeaderAttr(line, 'type') ?? '';
        const parent = parseHeaderAttr(line, 'parent');
        const node = { name, type, parent, pos: [0, 0], shapeId: null, occluderId: null, oneWay: false };
        nodes.push(node);
        section = { kind: 'node', node };
      } else {
        section = null;
      }
      continue;
    }

    if (!section) continue;
    if (section.kind === 'sub' && section.id) {
      if (section.type === 'RectangleShape2D' && line.startsWith('size')) {
        const vec = parseVector2(line);
        if (vec) rectShapes.set(section.id, { w: vec[0], h: vec[1] });
      } else if (section.type === 'OccluderPolygon2D') {
        const poly = occPolys.get(section.id);
        if (poly && line.startsWith('closed')) {
          poly.closed = !line.includes('false');
        } else if (poly && line.startsWith('polygon')) {
          const openIdx = line.indexOf('PackedVector2Array(');
          const closeIdx = line.lastIndexOf(')');
          if (openIdx !== -1 && closeIdx > openIdx) {
            const inner = line.slice(openIdx + 'PackedVector2Array('.length, closeIdx);
            const nums = inner
              .split(',')
              .map((s) => Number.parseFloat(s.trim()))
              .filter((n) => Number.isFinite(n));
            const pts = [];
            for (let i = 0; i + 1 < nums.length; i += 2) {
              pts.push([nums[i], nums[i + 1]]);
            }
            poly.points = pts;
          }
        }
      }
    } else if (section.kind === 'node') {
      const { node } = section;
      if (line.startsWith('position')) {
        const vec = parseVector2(line);
        if (vec) node.pos = vec;
      } else if (line.startsWith('shape')) {
        const ref = parseSubResourceRef(line);
        if (ref) node.shapeId = ref;
      } else if (line.startsWith('occluder')) {
        const ref = parseSubResourceRef(line);
        if (ref) node.occluderId = ref;
      } else if (line.startsWith('one_way_collision')) {
        node.oneWay = line.includes('true');
      }
    }
  }

  // Resolve node world paths & positions
  const nodeByPath = new Map();
  const worldPos = (node) => {
    let x = node.pos[0];
    let y = node.pos[1];
    let p = node.parent;
    let guard = 0;
    while (p && p !== '.' && guard < 32) {
      const parentNode = nodeByPath.get(p);
      if (!parentNode) break;
      x += parentNode.pos[0];
      y += parentNode.pos[1];
      p = parentNode.parent;
      guard += 1;
    }
    return [x, y];
  };

  for (const node of nodes) {
    const key = node.parent && node.parent !== '.' ? `${node.parent}/${node.name}` : node.name;
    nodeByPath.set(key, node);
  }

  const solids = [];
  const occluders = [];
  const spawns = [];
  const goals = [];

  for (const node of nodes) {
    const [wx, wy] = worldPos(node);
    if (node.type === 'CollisionShape2D' && node.shapeId && rectShapes.has(node.shapeId)) {
      const parentNode = node.parent && node.parent !== '.' ? nodeByPath.get(node.parent) : null;
      if (!parentNode || parentNode.type === 'StaticBody2D' || parentNode.type === 'AnimatableBody2D') {
        const shape = rectShapes.get(node.shapeId);
        if (shape.w > 0 && shape.h > 0) {
          const solidId = parentNode ? `${parentNode.name}_${node.name}` : node.name;
          solids.push({
            id: solidId,
            x: Number((wx - shape.w * 0.5).toFixed(2)),
            y: Number((wy - shape.h * 0.5).toFixed(2)),
            w: Number(shape.w.toFixed(2)),
            h: Number(shape.h.toFixed(2)),
            ...(node.oneWay ? { oneWay: true } : {}),
          });
        }
      }
    } else if (node.type === 'LightOccluder2D' && node.occluderId && occPolys.has(node.occluderId)) {
      const poly = occPolys.get(node.occluderId);
      occluders.push({
        id: node.name,
        points: poly.points.map(([px, py]) => [Number((px + wx).toFixed(2)), Number((py + wy).toFixed(2))]),
        closed: poly.closed,
      });
    } else if (node.type === 'Marker2D') {
      if (/^spawn/i.test(node.name)) {
        spawns.push({ id: node.name, x: Number(wx.toFixed(2)), y: Number(wy.toFixed(2)) });
      } else if (/^goal/i.test(node.name)) {
        goals.push({ id: node.name, x: Number(wx.toFixed(2)), y: Number(wy.toFixed(2)) });
      }
    }
  }

  // Enclose all extracted coordinates in bounds with padding
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const expand = (x, y) => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  for (const s of solids) {
    expand(s.x, s.y);
    expand(s.x + s.w, s.y + s.h);
  }
  for (const p of [...spawns, ...goals]) expand(p.x, p.y);
  for (const o of occluders) for (const [x, y] of o.points) expand(x, y);
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 640;
    maxY = 360;
  }

  const effectiveActor = actor ?? {
    width: 24,
    height: 48,
    maxJumpHeight: 120,
    maxJumpDistance: 180,
    maxStepHeight: 16,
  };

  return {
    $schema: LEVEL_COLLISION_SCHEMA_URI,
    schemaVersion: 1,
    bounds: {
      x: Math.floor(minX - 16),
      y: Math.floor(minY - Math.max(64, effectiveActor.height + 16)),
      w: Math.max(64, Math.ceil(maxX - minX + 32)),
      h: Math.max(64, Math.ceil(maxY - minY + Math.max(80, effectiveActor.height + 32))),
    },
    gridSize,
    actor: effectiveActor,
    spawns,
    goals,
    solids,
    occluders,
  };
}

export function runLevelLint({
  inputPath = null,
  fromTscnPath = null,
  outPath = null,
  emitJsonPath = null,
}) {
  if (inputPath && fromTscnPath) {
    throw new Pilot2DError('Cannot combine --input and --from-tscn', 2, 'CONFLICTING_FLAGS');
  }
  if (!inputPath && !fromTscnPath) {
    throw new Pilot2DError(
      'Missing required flag: pass either --input <level.json> or --from-tscn <scene.tscn>',
      2,
      'USAGE_ERROR',
    );
  }

  let level;
  let inputFile;
  let inputMode;
  if (fromTscnPath) {
    level = extractLevelFromTscn(fromTscnPath);
    inputFile = path.basename(fromTscnPath);
    inputMode = 'tscn';
  } else {
    level = readJsonFileSafe(inputPath);
    inputFile = path.basename(inputPath);
    inputMode = 'json';
  }

  if (emitJsonPath) {
    const resolvedEmit = path.resolve(emitJsonPath);
    writeFileContained(path.dirname(resolvedEmit), path.basename(resolvedEmit), JSON.stringify(level, null, 2) + '\n', 'utf8');
  }

  const res = lintLevelCollision(level, { inputFile, inputMode });

  if (outPath) {
    const resolvedOut = path.resolve(outPath);
    resolveContainedPath(path.dirname(resolvedOut), path.basename(resolvedOut), {
      mustExist: false,
      rejectSymlinkLeaf: true,
    });
    writeFileContained(
      path.dirname(resolvedOut),
      path.basename(resolvedOut),
      JSON.stringify(res.report, null, 2) + '\n',
      'utf8',
    );
  }

  return res;
}
