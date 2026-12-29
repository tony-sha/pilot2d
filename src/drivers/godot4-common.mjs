import { Pilot2DError } from '../security/safe-io.mjs';
import { TELEMETRY_SCHEMA, validateTelemetry } from '../schema/telemetry.mjs';

export const DEFAULT_WARMUP_FRAMES = 12;

export const GODOT_PREFLIGHT_ERROR_PATTERNS = Object.freeze([
  /SCRIPT ERROR:/i,
  /Parse Error:/i,
  /Compile Error:/i,
  /Failed to load script/i,
  /Failed to instantiate an autoload/i,
  /Failed loading resource:.*\.gd/i,
  /PILOT2D_PREFLIGHT_ERROR:/i,
]);

export const RUNTIME_STDERR_ERROR_PATTERNS = Object.freeze([
  /^SCRIPT ERROR:/m,
  /^USER ERROR:/m,
  /^ERROR:/m,
  /Parse Error:/i,
  /Compile Error:/i,
  /Failed to load script/i,
  /Failed to instantiate an autoload/i,
  /CRASH:/i,
]);

const PREFLIGHT_GD_SCRIPT = `extends SceneTree

func _init() -> void:
\tcall_deferred("_check_all")

func _check_all() -> void:
\tvar list_path := ""
\tfor arg in OS.get_cmdline_user_args():
\t\tvar s := str(arg)
\t\tif s.begins_with("--pilot2d-list="):
\t\t\tlist_path = s.substr(15)
\tif list_path.is_empty() or not FileAccess.file_exists(list_path):
\t\tprinterr("PILOT2D_PREFLIGHT_ERROR: Missing script list file")
\t\tquit(2)
\t\treturn
\tvar text := FileAccess.get_file_as_string(list_path)
\tvar checked := 0
\tfor line in text.split("\\n"):
\t\tvar p := line.strip_edges()
\t\tif p.is_empty() or not p.begins_with("res://"):
\t\t\tcontinue
\t\tchecked += 1
\t\tvar res = ResourceLoader.load(p, "", ResourceLoader.CACHE_MODE_IGNORE)
\t\tif res == null:
\t\t\tprinterr("PILOT2D_PREFLIGHT_ERROR: Failed to load " + p)
\tprint("PILOT2D_PREFLIGHT_CHECKED=", checked)
\tquit(0)
`;

/**
 * Resolve effective warmupFrames by precedence:
 * CLI --warmup-frames > replay.warmupFrames > gate.runtime.warmupFrames > default (12).
 */
export function resolveWarmupFrames({ cliWarmupFrames, replay, gate } = {}) {
  const candidates = [
    { value: cliWarmupFrames, label: '--warmup-frames' },
    { value: replay?.warmupFrames, label: 'replay.warmupFrames' },
    { value: gate?.runtime?.warmupFrames, label: 'gate.runtime.warmupFrames' },
  ];
  for (const { value, label } of candidates) {
    if (value !== undefined) {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 600) {
        throw new Pilot2DError(`${label} must be an integer in [0, 600]`, 2, 'USAGE_ERROR');
      }
      return value;
    }
  }
  return DEFAULT_WARMUP_FRAMES;
}

/**
 * Aggregate per-session startup times (ms).
 * Uses median when >= 3 sessions to filter transient single-session OS launch stalls,
 * while always preserving maxStartupMs and sessionStartupMs[].
 */
export function aggregateStartupMs(sessionStartupMs = []) {
  const valid = Array.isArray(sessionStartupMs)
    ? sessionStartupMs.filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    : [];
  if (valid.length === 0) {
    return { startupMs: 0, maxStartupMs: 0, sessionStartupMs: [] };
  }
  const sorted = [...valid].sort((a, b) => a - b);
  const maxStartupMs = sorted[sorted.length - 1];
  let startupMs = maxStartupMs;
  if (sorted.length >= 3) {
    const mid = Math.floor(sorted.length / 2);
    startupMs = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }
  return {
    startupMs: Number(startupMs.toFixed(1)),
    maxStartupMs: Number(maxStartupMs.toFixed(1)),
    sessionStartupMs: valid.map((v) => Number(v.toFixed(1))),
  };
}

/**
 * Partition replay checkpoints into ordered live Godot sessions.
 * A checkpoint without `continueFrom` starts a new session.
 * A checkpoint with `continueFrom` appends to the active session so input actions execute live.
 */
export function partitionReplaySessions(replay) {
  const sessions = [];
  let current = null;
  const currentIds = new Set();

  for (const cp of replay.checkpoints) {
    const isContinuation = typeof cp.continueFrom === 'string' && cp.continueFrom.length > 0;
    if (!isContinuation || !current || !currentIds.has(cp.continueFrom)) {
      const launchArgs = Array.isArray(cp.launchArgs) ? [...cp.launchArgs] : [];
      if (!launchArgs.some((a) => a.startsWith('--seed='))) {
        launchArgs.push(`--seed=${replay.seed}`);
      }
      current = {
        launchArgs,
        checkpoints: [cp],
      };
      sessions.push(current);
      currentIds.clear();
      currentIds.add(cp.id);
    } else {
      current.checkpoints.push(cp);
      currentIds.add(cp.id);
    }
  }

  return sessions;
}

/**
 * Build override.cfg content enabling off-screen no-focus real GPU rendering.
 * Accepts either (width, height, existingText) or ({ width, height, existingText }).
 */
export function buildOverrideCfgContent(widthOrOpts, heightArg, existingTextArg = '') {
  let width = widthOrOpts;
  let height = heightArg;
  let existingText = existingTextArg;
  if (widthOrOpts !== null && typeof widthOrOpts === 'object') {
    width = widthOrOpts.width;
    height = widthOrOpts.height;
    existingText = widthOrOpts.existingText ?? '';
  }

  const block = [
    '[display]',
    '',
    `window/size/viewport_width=${width}`,
    `window/size/viewport_height=${height}`,
    'window/size/no_focus=true',
    'window/size/hidden=true',
    '',
  ].join('\n');

  if (!existingText || existingText.trim().length === 0) {
    return block;
  }

  const filteredLines = existingText.split(/\r?\n/).filter((line) => {
    const trimmed = line.trim();
    return !(
      trimmed.startsWith('window/size/viewport_width=') ||
      trimmed.startsWith('window/size/viewport_height=') ||
      trimmed.startsWith('window/size/no_focus=') ||
      trimmed.startsWith('window/size/hidden=')
    );
  });
  return `${filteredLines.join('\n').trimEnd()}\n\n${block}`;
}

/**
 * Return the headless GDScript syntax/resource preflight SceneTree script.
 */
export function buildPreflightGdScript() {
  return PREFLIGHT_GD_SCRIPT;
}

/**
 * Parse stdout, stderr, and exit status from the headless GDScript preflight script.
 */
export function parsePreflightDiagnostics(stdout, stderr, status = 0, expectedCount = null) {
  const combined = `${stdout || ''}\n${stderr || ''}`;
  const errors = [];
  let reportedChecked = null;

  for (const rawLine of combined.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const countMatch = trimmed.match(/^PILOT2D_PREFLIGHT_CHECKED=(\d+)$/);
    if (countMatch) {
      reportedChecked = Number.parseInt(countMatch[1], 10);
      continue;
    }
    if (GODOT_PREFLIGHT_ERROR_PATTERNS.some((re) => re.test(trimmed))) {
      errors.push(trimmed);
    }
  }

  const checkedFiles = reportedChecked !== null
    ? reportedChecked
    : (typeof expectedCount === 'number' ? expectedCount : 0);

  if (status !== 0 || errors.length > 0) {
    return {
      ok: false,
      checkedFiles,
      checkedScripts: checkedFiles,
      errors: errors.length > 0 ? errors : [`Godot preflight exited with status ${status}`],
    };
  }

  return {
    ok: true,
    checkedFiles,
    checkedScripts: checkedFiles,
    errors: [],
  };
}

/**
 * Classify Godot runtime stderr/stdout lines into error lines and warning counts.
 * Excludes PILOT2D_RUNTIME_ERROR lines already counted in session JSON telemetry.
 */
export function classifyGodotStderrErrors(stderrText, stdoutText = '') {
  const errors = [];
  let warnings = 0;
  const combined = `${stderrText || ''}\n${stdoutText || ''}`;

  for (const rawLine of combined.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(WARNING:|SCRIPT WARNING:)/i.test(line)) {
      warnings += 1;
      continue;
    }
    if (line.startsWith('PILOT2D_RUNTIME_ERROR:')) continue;
    if (RUNTIME_STDERR_ERROR_PATTERNS.some((re) => re.test(line))) {
      errors.push(line);
    }
  }

  return { errors, warnings };
}

/**
 * Merge ordered Godot session telemetry records into canonical telemetry.json v1 shape,
 * validating strictly via validateTelemetry before returning.
 */
export function mergeSessionTelemetry({
  replay,
  warmupFrames,
  engineVersion = 'godot-4.x',
  sessionResults = [],
  extraRuntimeErrors = 0,
  extraWarnings = 0,
  stderrErrors = [],
  remoteMeta = undefined,
  runner = 'godot4',
}) {
  let resolvedEngineVersion = engineVersion;
  let renderingDriver = null;
  let renderingMethod = null;
  let totalRuntimeErrors = Number.isFinite(extraRuntimeErrors) ? Math.max(0, Math.round(extraRuntimeErrors)) : 0;
  let totalWarnings = Number.isFinite(extraWarnings) ? Math.max(0, Math.round(extraWarnings)) : 0;
  const sessionStartupMs = [];
  let maxDrawCalls = 0;
  let maxFrameSpikeMs = null;
  let maxP99FrameMs = null;
  let fpsWeightedSum = 0;
  let fpsWeightCount = 0;
  let minOnePctLowFps = Number.POSITIVE_INFINITY;
  const allCheckpoints = [];
  const allFilmstrips = [];
  const mergedStderrErrors = Array.isArray(stderrErrors) ? [...stderrErrors] : [];

  for (const entry of sessionResults) {
    if (!entry || typeof entry !== 'object') continue;
    const st = entry.telemetry ?? entry;
    const detectedErrs = Array.isArray(entry.detectedErrs) ? entry.detectedErrs : [];
    const entryWarnings = typeof entry.warningCount === 'number' ? entry.warningCount : 0;
    const entryRuntimeErrors = typeof entry.extraRuntimeErrors === 'number' ? entry.extraRuntimeErrors : 0;

    if (entryRuntimeErrors > 0) {
      totalRuntimeErrors += entryRuntimeErrors;
    }
    if (entryWarnings > 0) {
      totalWarnings += entryWarnings;
    }
    if (detectedErrs.length > 0) {
      mergedStderrErrors.push(...detectedErrs);
    }

    if (!st || typeof st !== 'object') continue;

    if (typeof st.engineVersion === 'string' && st.engineVersion.length > 0) {
      resolvedEngineVersion = st.engineVersion;
    }
    if (typeof st.renderingDriver === 'string') renderingDriver = st.renderingDriver;
    if (typeof st.renderingMethod === 'string') renderingMethod = st.renderingMethod;

    if (typeof st.startupMs === 'number' && Number.isFinite(st.startupMs) && st.startupMs >= 0) {
      sessionStartupMs.push(st.startupMs);
    }
    if (typeof st.runtimeErrors === 'number' && Number.isFinite(st.runtimeErrors)) {
      totalRuntimeErrors += Math.max(0, Math.round(st.runtimeErrors));
    }
    if (typeof st.maxDrawCalls === 'number' && st.maxDrawCalls > maxDrawCalls) {
      maxDrawCalls = Math.round(st.maxDrawCalls);
    }
    if (typeof st.maxFrameSpikeMs === 'number' && Number.isFinite(st.maxFrameSpikeMs) && st.maxFrameSpikeMs >= 0) {
      maxFrameSpikeMs = maxFrameSpikeMs === null ? st.maxFrameSpikeMs : Math.max(maxFrameSpikeMs, st.maxFrameSpikeMs);
    }
    if (typeof st.p99FrameMs === 'number' && Number.isFinite(st.p99FrameMs) && st.p99FrameMs >= 0) {
      maxP99FrameMs = maxP99FrameMs === null ? st.p99FrameMs : Math.max(maxP99FrameMs, st.p99FrameMs);
    }
    const cpList = Array.isArray(st.checkpoints) ? st.checkpoints : [];
    if (typeof st.avgFps === 'number' && st.avgFps > 0) {
      const weight = Math.max(1, cpList.length);
      fpsWeightedSum += st.avgFps * weight;
      fpsWeightCount += weight;
    }
    if (typeof st.onePercentLowFps === 'number' && st.onePercentLowFps > 0) {
      minOnePctLowFps = Math.min(minOnePctLowFps, st.onePercentLowFps);
    }

    for (const cp of cpList) {
      allCheckpoints.push({
        id: String(cp.id),
        frameFile: String(cp.frameFile),
        frameIndex: Math.max(0, Math.round(Number(cp.frameIndex ?? 0))),
        avgFps: Number(cp.avgFps ?? 0),
        drawCalls: Math.max(0, Math.round(Number(cp.drawCalls ?? 0))),
        errors: Math.max(0, Math.round(Number(cp.errors ?? 0))) + (detectedErrs.length > 0 ? detectedErrs.length : 0),
        ...(Array.isArray(cp.rois) && cp.rois.length > 0 ? { rois: cp.rois } : {}),
        ...(cp.customMetrics && typeof cp.customMetrics === 'object' ? { customMetrics: cp.customMetrics } : {}),
      });
    }
    const fsList = Array.isArray(st.filmstrips) ? st.filmstrips : [];
    for (const fsItem of fsList) {
      if (!fsItem || typeof fsItem !== 'object') continue;
      if (allFilmstrips.length >= 8) break;
      const safeFrames = Array.isArray(fsItem.frames)
        ? fsItem.frames.slice(0, 24).map((fr) => ({
            frame: Math.max(0, Math.round(Number(fr.frame ?? 0))),
            ...(typeof fr.file === 'string' ? { file: fr.file } : {}),
            ...(typeof fr.state === 'string' ? { state: fr.state } : {}),
            ...(typeof fr.clip === 'string' ? { clip: fr.clip } : {}),
            ...(typeof fr.phase === 'string' ? { phase: fr.phase } : {}),
            ...(Array.isArray(fr.hitboxRects) ? { hitboxRects: fr.hitboxRects } : {}),
            ...(Array.isArray(fr.centroid) && fr.centroid.length === 2
              ? { centroid: [Number(fr.centroid[0]), Number(fr.centroid[1])] }
              : {}),
          }))
        : [];
      const fsId = String(fsItem.id ?? `filmstrip_${allFilmstrips.length}`);
      allFilmstrips.push({
        id: fsId,
        output: String(fsItem.output ?? 'action-filmstrip.png'),
        reportFile: `${fsId.replaceAll(/[^A-Za-z0-9._-]/g, '_')}-filmstrip.json`,
        ...(typeof fsItem.checkpointId === 'string' && fsItem.checkpointId.length > 0
          ? { checkpointId: fsItem.checkpointId }
          : {}),
        frameCount: safeFrames.length,
        annotated: fsItem.annotated !== false,
        frames: safeFrames,
      });
    }
  }

  if (allCheckpoints.length === 0) {
    return {
      ok: false,
      engineVersion: resolvedEngineVersion,
      renderingDriver,
      renderingMethod,
      totalRuntimeErrors: Math.max(1, totalRuntimeErrors),
      totalWarnings,
      stderrErrors: mergedStderrErrors,
      telemetry: null,
    };
  }

  const startupStats = aggregateStartupMs(sessionStartupMs);
  const effectiveWarmup = warmupFrames !== undefined ? warmupFrames : (replay.warmupFrames ?? DEFAULT_WARMUP_FRAMES);
  const telemetry = {
    $schema: TELEMETRY_SCHEMA,
    runner,
    engineVersion: resolvedEngineVersion,
    seed: replay.seed,
    resolution: replay.resolution,
    fixedFps: replay.fixedFps ?? replay.fixedPhysicsFps ?? 60,
    warmupFrames: effectiveWarmup,
    startupMs: startupStats.startupMs,
    maxStartupMs: startupStats.maxStartupMs,
    sessionStartupMs: startupStats.sessionStartupMs,
    runtimeErrors: totalRuntimeErrors,
    warnings: totalWarnings,
    avgFps: fpsWeightCount > 0 ? Number((fpsWeightedSum / fpsWeightCount).toFixed(2)) : 0,
    onePercentLowFps: Number.isFinite(minOnePctLowFps) ? Number(minOnePctLowFps.toFixed(2)) : 0,
    ...(maxFrameSpikeMs !== null ? { maxFrameSpikeMs: Number(maxFrameSpikeMs.toFixed(2)) } : {}),
    ...(maxP99FrameMs !== null ? { p99FrameMs: Number(maxP99FrameMs.toFixed(2)) } : {}),
    maxDrawCalls,
    checkpoints: allCheckpoints,
    ...(allFilmstrips.length > 0 ? { filmstrips: allFilmstrips } : {}),
    ...(remoteMeta !== undefined ? { remote: remoteMeta } : {}),
  };

  const telCheck = validateTelemetry(telemetry);
  if (!telCheck.ok) {
    throw new Pilot2DError(
      `Generated telemetry failed schema validation: ${telCheck.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'TELEMETRY_INVALID',
    );
  }

  return {
    ok: true,
    engineVersion: resolvedEngineVersion,
    renderingDriver,
    renderingMethod,
    totalRuntimeErrors,
    totalWarnings,
    stderrErrors: mergedStderrErrors,
    telemetry,
  };
}
