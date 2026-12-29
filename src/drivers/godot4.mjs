import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertNoNullByte,
  ensureDir,
  Pilot2DError,
  readJsonFileSafe,
  resolveContainedPath,
  spawnFileCapture,
  writeFileContained,
} from '../security/safe-io.mjs';
import { evaluateRun } from '../gate/evaluate.mjs';
import { composeReport } from '../visual/contact-sheet.mjs';
import { lintDeAi } from '../lint/de-ai.mjs';
import {
  aggregateStartupMs,
  buildOverrideCfgContent,
  buildPreflightGdScript,
  classifyGodotStderrErrors,
  DEFAULT_WARMUP_FRAMES,
  mergeSessionTelemetry,
  parsePreflightDiagnostics,
  partitionReplaySessions,
  resolveWarmupFrames,
} from './godot4-common.mjs';

const SKIP_SCAN_DIRS = new Set(['.godot', '.git', 'node_modules']);

export {
  DEFAULT_WARMUP_FRAMES,
  resolveWarmupFrames,
  aggregateStartupMs,
  partitionReplaySessions,
  partitionReplaySessions as partitionSessions,
  buildOverrideCfgContent,
  buildPreflightGdScript,
  parsePreflightDiagnostics,
  classifyGodotStderrErrors,
  mergeSessionTelemetry,
};

/**
 * Fail closed on macOS when local GUI Godot rendering is not explicitly permitted.
 * Prevents unexpected window/keyboard focus theft during automated runs.
 */
export function assertLocalGuiAllowed({
  allowLocalGui = false,
  platform = process.platform,
  env = process.env,
} = {}) {
  if (platform === 'darwin' && allowLocalGui !== true && env?.PILOT2D_ALLOW_LOCAL_GUI !== '1') {
    throw new Pilot2DError(
      'LOCAL_GUI_BLOCKED_ON_MACOS: Local GUI Godot verification is blocked on macOS by default to prevent stealing window/keyboard focus. Use --backend linux-vm for zero-focus-steal local Linux VM (Xvfb + Mesa) verification, --host <ssh-host> for remote GPU verification, --preflight-only for pure headless GDScript/schema validation, or pass --allow-local-gui (or PILOT2D_ALLOW_LOCAL_GUI=1) to explicitly permit local GUI focus.',
      2,
      'LOCAL_GUI_BLOCKED_ON_MACOS',
    );
  }
}

/**
 * Locate a runnable Godot 4 binary cleanly.
 */
export function locateGodotBinary(explicitBin = null) {
  const candidates = [];
  if (typeof explicitBin === 'string' && explicitBin.length > 0) {
    candidates.push(explicitBin);
  } else {
    if (typeof process.env.PILOT2D_GODOT_BIN === 'string' && process.env.PILOT2D_GODOT_BIN.length > 0) {
      candidates.push(process.env.PILOT2D_GODOT_BIN);
    }
    candidates.push('/Applications/Godot.app/Contents/MacOS/Godot', '/opt/homebrew/bin/godot', 'godot');
  }

  for (const cand of candidates) {
    if (cand.includes('\0')) continue;
    if (cand.startsWith('/') && !fs.existsSync(cand)) continue;
    const probe = spawnFileCapture(cand, ['--version'], { timeout: 8000 });
    if (!probe.error && probe.status === 0) {
      const text = `${probe.stdout || ''}\n${probe.stderr || ''}`.trim();
      const firstLine = text.split('\n').find((l) => l.trim().length > 0) ?? '4.x';
      return { binary: cand, version: firstLine };
    }
  }

  throw new Pilot2DError(
    'Godot 4 binary not found. Install via "pilot2d setup godot --yes" or set PILOT2D_GODOT_BIN / --godot-bin.',
    2,
    'GODOT_NOT_FOUND',
  );
}

/**
 * Recursively gather all `.gd` script paths inside projectDir as `res://...` strings,
 * ignoring `.godot/`, `.git/`, and `node_modules/`. Blocks escaping symlinks.
 */
export function collectProjectScripts(projectDir) {
  const realRoot = fs.realpathSync(projectDir);
  const found = [];

  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIP_SCAN_DIRS.has(entry.name)) continue;
      const absPath = path.join(dir, entry.name);
      const stat = fs.lstatSync(absPath);
      if (stat.isSymbolicLink()) {
        let realTarget;
        try {
          realTarget = fs.realpathSync(absPath);
        } catch {
          continue;
        }
        const relCheck = path.relative(realRoot, realTarget);
        if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          continue;
        }
        continue;
      }
      if (stat.isDirectory()) {
        walk(absPath);
      } else if (stat.isFile() && entry.name.endsWith('.gd')) {
        const rel = path.relative(projectDir, absPath).split(path.sep).join('/');
        found.push(`res://${rel}`);
      }
    }
  }

  walk(projectDir);
  return found.sort();
}

/**
 * Run headless Godot 4.x GDScript preflight across all project `.gd` files
 * using a temp SceneTree script with `--headless --audio-driver Dummy` (zero GUI/audio grab).
 */
export function runGdscriptPreflight({ godotBin, projectDir, timeoutMs = 30_000 }) {
  const scripts = collectProjectScripts(projectDir);
  if (scripts.length === 0) {
    return { ok: true, checkedScripts: 0, checkedFiles: 0, errors: [] };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-preflight-'));
  try {
    const preflightGd = path.join(tmpDir, 'preflight.gd');
    const listFile = path.join(tmpDir, 'scripts.txt');
    fs.writeFileSync(preflightGd, buildPreflightGdScript(), 'utf8');
    fs.writeFileSync(listFile, scripts.join('\n') + '\n', 'utf8');

    const res = spawnFileCapture(
      godotBin,
      [
        '--headless',
        '--audio-driver',
        'Dummy',
        '--path',
        projectDir,
        '--script',
        preflightGd,
        '--',
        `--pilot2d-list=${listFile}`,
      ],
      { timeout: timeoutMs },
    );

    if (res.error) {
      return {
        ok: false,
        checkedScripts: scripts.length,
        checkedFiles: scripts.length,
        errors: [`Godot preflight execution error: ${res.error.message}`],
      };
    }

    return parsePreflightDiagnostics(res.stdout, res.stderr, res.status ?? 1, scripts.length);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function assertSafeOutputDir(outDir) {
  assertNoNullByte(outDir, 'output directory');
  const resolved = path.resolve(outDir);
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new Pilot2DError(
        'Path containment violation: refusing to write verification output through symlink directory',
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

/**
 * Execute Godot 4 verification loop:
 * - Validates project, symlink containment, and capture paths.
 * - With `preflightOnly: true`, runs pure `--headless --audio-driver Dummy` GDScript preflight
 *   with zero GUI windows and zero `override.cfg` mutation.
 * - Otherwise enforces `assertLocalGuiAllowed` (fail-closed on macOS by default) before touching
 *   `override.cfg` or spawning Godot.
 */
function verifyGodot4({
  projectDir,
  replay,
  gate,
  artBible = null,
  outDir,
  timeoutMs = 60_000,
  warmupFrames: cliWarmupFrames = undefined,
  video = false,
  godotBin = null,
  preflightOnly = false,
  allowLocalGui = false,
  debugOverlay = false,
  debugCollisions = false,
  strictFps = false,
  deAi = true,
  deAiRulesPath = null,
  platform = process.platform,
  env = process.env,
}) {
  const effectiveWarmupFrames = resolveWarmupFrames({ cliWarmupFrames, replay, gate });
  assertNoNullByte(projectDir, 'project directory');
  const resolvedProject = path.resolve(projectDir);
  if (!fs.existsSync(resolvedProject) || !fs.statSync(resolvedProject).isDirectory()) {
    throw new Pilot2DError(`Godot project directory not found`, 2, 'ENOENT');
  }
  resolveContainedPath(resolvedProject, 'project.godot', { mustExist: true });

  // Reject symlinked override.cfg before any modification or guard bypass
  const overridePath = resolveContainedPath(resolvedProject, 'override.cfg', {
    mustExist: false,
    rejectSymlinkLeaf: true,
  });

  // Reject symlinked output directory and validate every capture target before running Godot
  const resolvedOut = assertSafeOutputDir(outDir);
  for (const cp of replay.checkpoints) {
    resolveContainedPath(resolvedOut, cp.capture, { mustExist: false, rejectSymlinkLeaf: true });
    if (Array.isArray(cp.filmstrips)) {
      for (const fsItem of cp.filmstrips) {
        resolveContainedPath(resolvedOut, fsItem.output, { mustExist: false, rejectSymlinkLeaf: true });
      }
    }
  }
  if (Array.isArray(replay.filmstrips)) {
    for (const fsItem of replay.filmstrips) {
      resolveContainedPath(resolvedOut, fsItem.output, { mustExist: false, rejectSymlinkLeaf: true });
    }
  }
  resolveContainedPath(resolvedOut, 'telemetry.json', { mustExist: false, rejectSymlinkLeaf: true });
  resolveContainedPath(resolvedOut, 'gate-result.json', { mustExist: false, rejectSymlinkLeaf: true });

  // De-AI prose & UI guard (default ON; bypass with --no-de-ai)
  let deAiReport = null;
  if (deAi !== false) {
    const deAiRes = lintDeAi({ projectDir: resolvedProject, rulesPath: deAiRulesPath });
    deAiReport = deAiRes.report;
    if (!deAiRes.ok) {
      const failures = deAiRes.report.findings.map(
        (f) => `[de-ai:${f.ruleId}] ${f.file}:${f.line} matched "${f.matched}"`,
      );
      return {
        ok: false,
        exitCode: 1,
        mode: preflightOnly ? 'preflight-only' : 'local-gpu',
        phase: 'de-ai',
        driver: 'godot4',
        deAiReport,
        deAiFindings: deAiRes.report.findings,
        failures,
      };
    }
  }

  // Pure headless preflight-only mode: zero GUI window, zero override.cfg mutation
  if (preflightOnly) {
    const godot = locateGodotBinary(godotBin);
    const preflight = runGdscriptPreflight({
      godotBin: godot.binary,
      projectDir: resolvedProject,
      timeoutMs: Math.min(timeoutMs, 30_000),
    });
    return {
      ok: preflight.ok,
      exitCode: preflight.ok ? 0 : 1,
      mode: 'preflight-only',
      phase: preflight.ok ? 'done' : 'preflight',
      driver: 'godot4',
      godotVersion: godot.version,
      engineVersion: godot.version,
      ...(deAiReport ? { deAiReport } : {}),
      preflight: {
        checkedFiles: preflight.checkedFiles ?? preflight.checkedScripts,
        checkedScripts: preflight.checkedScripts,
        errors: preflight.errors,
      },
      failures: preflight.errors,
    };
  }

  // Fail closed on macOS BEFORE locating Godot, mutating override.cfg, or spawning any GUI process
  assertLocalGuiAllowed({ allowLocalGui, platform, env });

  const godot = locateGodotBinary(godotBin);

  // 1. GDScript / Project syntax preflight (pure headless)
  const preflight = runGdscriptPreflight({
    godotBin: godot.binary,
    projectDir: resolvedProject,
    timeoutMs: Math.min(timeoutMs, 30_000),
  });
  if (!preflight.ok) {
    return {
      ok: false,
      exitCode: 1,
      phase: 'preflight',
      driver: 'godot4',
      engineVersion: godot.version,
      preflight,
      failures: preflight.errors,
    };
  }

  ensureDir(resolvedOut);
  const [resW, resH] = replay.resolution;
  const sessions = partitionReplaySessions(replay);
  const tmpSessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-sessions-'));

  let hadOriginalOverride = false;
  let originalOverrideBytes = null;
  const sessionTempTelemetryNames = [];

  try {
    // 2. Save exact existing override.cfg if present, then apply run-scoped off-screen GPU config
    try {
      const ovStat = fs.lstatSync(overridePath);
      if (ovStat.isSymbolicLink()) {
        throw new Pilot2DError(
          'Path containment violation: refusing to modify symlinked override.cfg',
          2,
          'SYMLINK_ESCAPE',
        );
      }
      if (ovStat.isFile()) {
        hadOriginalOverride = true;
        originalOverrideBytes = fs.readFileSync(overridePath);
      }
    } catch (err) {
      if (err instanceof Pilot2DError) throw err;
      if (err.code !== 'ENOENT') throw err;
    }

    const existingOverrideText = originalOverrideBytes ? originalOverrideBytes.toString('utf8') : '';
    const overrideContent = buildOverrideCfgContent(resW, resH, existingOverrideText);
    writeFileContained(resolvedProject, 'override.cfg', overrideContent, 'utf8');

    // 3. Execute ordered live GPU replay sessions
    const sessionResults = [];
    const stderrErrors = [];
    let extraRuntimeErrors = 0;
    let extraWarnings = 0;

    for (let sIdx = 0; sIdx < sessions.length; sIdx += 1) {
      const session = sessions[sIdx];
      const sessionManifestPath = path.join(tmpSessionDir, `session-${sIdx}.json`);
      const sessionTelemetryRel = `.pilot2d-session-${process.pid}-${sIdx}.json`;
      sessionTempTelemetryNames.push(sessionTelemetryRel);

      const sessionManifest = {
        seed: replay.seed,
        warmupFrames: effectiveWarmupFrames,
        ...(replay.fixedPhysicsFps !== undefined ? { fixedPhysicsFps: replay.fixedPhysicsFps } : {}),
        debugOverlay: Boolean(debugOverlay || replay.debugOverlay),
        debugCollisions: Boolean(debugCollisions || replay.debugCollisions),
        ...(Array.isArray(replay.filmstrips) && replay.filmstrips.length > 0
          ? { filmstrips: replay.filmstrips }
          : {}),
        outDir: resolvedOut,
        telemetryFile: sessionTelemetryRel,
        checkpoints: session.checkpoints,
      };
      fs.writeFileSync(sessionManifestPath, JSON.stringify(sessionManifest, null, 2), 'utf8');

      const args = [
        '--path',
        resolvedProject,
        '--fixed-fps',
        String(replay.fixedFps ?? replay.fixedPhysicsFps ?? 60),
        '--',
        ...session.launchArgs,
        `--pilot2d-session=${sessionManifestPath}`,
        `--pilot2d-out=${resolvedOut}`,
      ];

      const runRes = spawnFileCapture(godot.binary, args, { timeout: timeoutMs });
      if (runRes.error) {
        extraRuntimeErrors += 1;
        stderrErrors.push(`Godot session ${sIdx} spawn/timeout error: ${runRes.error.message}`);
        continue;
      }

      const classified = classifyGodotStderrErrors(runRes.stderr, runRes.stdout);
      extraWarnings += classified.warnings;
      const detectedErrs = classified.errors;
      if (detectedErrs.length > 0) {
        extraRuntimeErrors += detectedErrs.length;
      }
      if (runRes.status !== 0 && detectedErrs.length === 0) {
        extraRuntimeErrors += 1;
        stderrErrors.push(`Godot session ${sIdx} exited with non-zero status ${runRes.status}`);
      }

      const sessionTelemetryPath = resolveContainedPath(resolvedOut, sessionTelemetryRel, {
        mustExist: false,
        rejectSymlinkLeaf: true,
      });
      if (!fs.existsSync(sessionTelemetryPath)) {
        extraRuntimeErrors += 1;
        stderrErrors.push(...detectedErrs, `Godot session ${sIdx} did not emit session telemetry`);
        continue;
      }

      const st = readJsonFileSafe(sessionTelemetryPath);
      sessionResults.push({
        telemetry: st,
        detectedErrs,
        warningCount: 0,
      });
    }

    // 4. Clean intermediate session telemetry files from outDir
    for (const relName of sessionTempTelemetryNames) {
      const p = resolveContainedPath(resolvedOut, relName, { mustExist: false, rejectSymlinkLeaf: true });
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }

    // 5. Merge and validate canonical telemetry.json (zero absolute paths!)
    const merged = mergeSessionTelemetry({
      replay,
      warmupFrames: effectiveWarmupFrames,
      engineVersion: `godot-${godot.version.split(' ')[0]}`,
      sessionResults,
      extraRuntimeErrors,
      extraWarnings,
      stderrErrors,
      runner: 'godot4',
    });

    if (!merged.ok || !merged.telemetry) {
      return {
        ok: false,
        exitCode: 1,
        phase: 'runtime',
        driver: 'godot4',
        engineVersion: merged.engineVersion,
        runtimeErrors: merged.totalRuntimeErrors,
        failures: merged.stderrErrors.length > 0 ? merged.stderrErrors : ['No checkpoints captured from Godot session'],
      };
    }

    const { telemetry, renderingDriver, renderingMethod, engineVersion } = merged;
    writeFileContained(resolvedOut, 'telemetry.json', JSON.stringify(telemetry, null, 2) + '\n', 'utf8');

    // 6. Evaluate gate + optional art-bible + replay
    const gateResult = evaluateRun({
      telemetry,
      gate,
      artBible,
      replay,
      framesDir: resolvedOut,
      strictFps: Boolean(strictFps),
    });
    if (merged.stderrErrors.length > 0) {
      gateResult.stderrErrors = merged.stderrErrors;
    }
    writeFileContained(resolvedOut, 'gate-result.json', JSON.stringify(gateResult, null, 2) + '\n', 'utf8');

    // 7. Compose report artifacts honoring gate.outputs / --video
    const shouldVideo = Boolean(video || (gate.outputs?.videoClipSec ?? 0) > 0);
    const composed = composeReport({
      telemetry,
      framesDir: resolvedOut,
      outDir: resolvedOut,
      gateResult,
      replay,
      video: shouldVideo,
    });

    return {
      ok: gateResult.ok,
      exitCode: gateResult.ok ? 0 : 1,
      phase: gateResult.ok ? 'done' : 'gate',
      driver: 'godot4',
      engineVersion,
      renderingDriver,
      renderingMethod,
      checkedScripts: preflight.checkedScripts,
      sessionsExecuted: sessions.length,
      telemetry,
      gateResult,
      outputs: {
        telemetry: 'telemetry.json',
        gateResult: 'gate-result.json',
        ...composed.outputs,
      },
      failures: gateResult.failures,
    };
  } finally {
    // Guaranteed cleanup of intermediate telemetry files in outDir
    for (const relName of sessionTempTelemetryNames) {
      try {
        const p = resolveContainedPath(resolvedOut, relName, { mustExist: false, rejectSymlinkLeaf: true });
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // Ignore cleanup errors for already-rejected targets
      }
    }
    // Guaranteed restoration/removal of temporary override.cfg inside projectDir
    try {
      const checkStat = fs.lstatSync(overridePath);
      if (!checkStat.isSymbolicLink()) {
        if (hadOriginalOverride && originalOverrideBytes !== null) {
          fs.writeFileSync(overridePath, originalOverrideBytes);
        } else {
          fs.unlinkSync(overridePath);
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT' && hadOriginalOverride && originalOverrideBytes !== null) {
        fs.writeFileSync(overridePath, originalOverrideBytes);
      }
    }
    fs.rmSync(tmpSessionDir, { recursive: true, force: true });
  }
}

export const godot4Driver = {
  name: 'godot4',
  verify: verifyGodot4,
};
