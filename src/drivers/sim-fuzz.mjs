import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  assertNoNullByte,
  ensureDir,
  Pilot2DError,
  resolveContainedPath,
  writeFileContained,
} from '../security/safe-io.mjs';
import { containsHostPath } from '../schema/export.mjs';
import { locateGodotBinary } from './godot4.mjs';
import {
  SIM_FUZZ_REPORT_SCHEMA_URI,
  validateSimFuzzReport,
} from '../schema/sim-fuzz.mjs';

export const SIM_FUZZ_MAX_RUNS = 50_000;
export const SIM_FUZZ_MAX_CONCURRENCY = 16;
export const DEFAULT_SIM_FUZZ_TIMEOUT_MS = 60_000;

const OUTCOME_SPEC_RE = /^([A-Za-z0-9_.-]{1,64})=(\d+)$/;
const STDERR_ERROR_LINE_RE = /^(?:SCRIPT ERROR:|Parse Error:|ERROR:)/i;
const FORBIDDEN_OUTCOME_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isValidOutcomeName(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    !FORBIDDEN_OUTCOME_KEYS.has(name) &&
    !CONTROL_CHAR_RE.test(name) &&
    !containsHostPath(name)
  );
}

/**
 * Guard verifying every sim-fuzz Godot invocation is strictly headless with Dummy audio driver.
 */
export function assertHeadlessSimFuzzArgs(args) {
  if (!Array.isArray(args)) {
    throw new Pilot2DError('Godot sim-fuzz args must be an array', 2, 'INVALID_ARGS');
  }
  const hasHeadless = args.includes('--headless');
  const audioIdx = args.indexOf('--audio-driver');
  const hasDummyAudio = audioIdx >= 0 && args[audioIdx + 1] === 'Dummy';
  if (!hasHeadless || !hasDummyAudio) {
    throw new Pilot2DError(
      'SAFETY_VIOLATION: sim-fuzz must ALWAYS invoke Godot with --headless --audio-driver Dummy',
      2,
      'HEADLESS_REQUIRED',
    );
  }
  return args;
}

/**
 * Parse a `--require-outcome <name=minCount>` specification.
 */
export function parseRequireOutcomeSpec(raw) {
  if (typeof raw !== 'string') {
    throw new Pilot2DError('Invalid --require-outcome: expected <name=minCount>', 2, 'USAGE_ERROR');
  }
  const m = raw.trim().match(OUTCOME_SPEC_RE);
  if (!m) {
    throw new Pilot2DError(
      `Invalid --require-outcome "${raw}": expected <name=minCount> (e.g. victory=10)`,
      2,
      'USAGE_ERROR',
    );
  }
  if (FORBIDDEN_OUTCOME_KEYS.has(m[1])) {
    throw new Pilot2DError(
      `Forbidden outcome name "${m[1]}" in --require-outcome`,
      2,
      'INVALID_FLAGS',
    );
  }
  const minCount = Number.parseInt(m[2], 10);
  if (!Number.isSafeInteger(minCount) || minCount < 0) {
    throw new Pilot2DError(`Invalid --require-outcome minCount in "${raw}"`, 2, 'USAGE_ERROR');
  }
  return { name: m[1], minCount };
}

/**
 * Validate a `res://...gd` script path strictly inside `projectDir`.
 */
export function validateFuzzScriptPath(projectDir, scriptResPath) {
  if (typeof scriptResPath !== 'string' || scriptResPath.length === 0) {
    throw new Pilot2DError('Missing required flag --script <res://path/to/fuzz.gd>', 2, 'USAGE_ERROR');
  }
  if (
    scriptResPath.includes('\0') ||
    scriptResPath.includes('\r') ||
    scriptResPath.includes('\n') ||
    scriptResPath.includes('"') ||
    scriptResPath.includes("'") ||
    scriptResPath.includes('\\') ||
    scriptResPath.includes('..') ||
    !scriptResPath.startsWith('res://') ||
    !scriptResPath.endsWith('.gd') ||
    containsHostPath(scriptResPath)
  ) {
    throw new Pilot2DError(
      `Invalid --script "${scriptResPath}": expected safe res://...gd path without traversal, quotes, or newlines`,
      2,
      'INVALID_SCRIPT_PATH',
    );
  }
  const relPath = scriptResPath.slice('res://'.length);
  if (!relPath || relPath.startsWith('/') || relPath.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new Pilot2DError(`Invalid --script "${scriptResPath}"`, 2, 'INVALID_SCRIPT_PATH');
  }
  const realProject = fs.realpathSync(projectDir);
  const resolved = resolveContainedPath(realProject, relPath, {
    mustExist: true,
    rejectSymlinkLeaf: true,
  });
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Pilot2DError(`Script must be a regular file inside project: "${scriptResPath}"`, 2, 'SYMLINK_ESCAPE');
  }
  return { scriptResPath, relPath, absPath: resolved };
}

function assertSafeProjectDir(projectDir) {
  assertNoNullByte(projectDir, '--project');
  const resolved = path.resolve(projectDir);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Pilot2DError('Project directory not found for --project', 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect --project (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError('Path containment violation: refusing symlink for --project', 2, 'SYMLINK_ESCAPE');
  }
  if (!stat.isDirectory()) {
    throw new Pilot2DError('Expected directory for --project', 2, 'NOT_DIR');
  }
  return resolved;
}

function resolveConcurrency(rawConcurrency, runs) {
  if (rawConcurrency === undefined || rawConcurrency === null || rawConcurrency === 'auto') {
    const cpuCount = Math.max(1, os.cpus()?.length ?? 2);
    return Math.max(1, Math.min(cpuCount, 8, runs));
  }
  const str = String(rawConcurrency).trim();
  if (!/^\d+$/.test(str)) {
    throw new Pilot2DError('--concurrency must be "auto" or an integer in [1, 16]', 2, 'USAGE_ERROR');
  }
  const n = Number.parseInt(str, 10);
  if (!Number.isInteger(n) || n < 1 || n > SIM_FUZZ_MAX_CONCURRENCY) {
    throw new Pilot2DError('--concurrency must be an integer in [1, 16]', 2, 'USAGE_ERROR');
  }
  return Math.max(1, Math.min(n, runs));
}

function partitionShards(seedStart, runs, concurrency) {
  const shardCount = Math.max(1, Math.min(concurrency, runs));
  const base = Math.floor(runs / shardCount);
  const rem = runs % shardCount;
  const shards = [];
  let cursor = seedStart;
  for (let i = 0; i < shardCount; i += 1) {
    const count = base + (i < rem ? 1 : 0);
    shards.push({ index: i, seedStart: cursor, seedCount: count });
    cursor += count;
  }
  return shards;
}

function countStderrErrorLines(stderrText) {
  if (!stderrText) return 0;
  let count = 0;
  for (const rawLine of String(stderrText).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (STDERR_ERROR_LINE_RE.test(line)) {
      count += 1;
    }
  }
  return count;
}

function runProcessWithTimeout(binary, args, { timeoutMs, cwd }) {
  assertHeadlessSimFuzzArgs(args);
  const started = Date.now();
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer = null;

    let proc;
    try {
      proc = spawn(binary, args, {
        shell: false,
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        exitCode: 2,
        timedOut: false,
        durationMs: Date.now() - started,
        stdout: '',
        stderr: `spawn error: ${err.message}`,
      });
      return;
    }

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill('SIGTERM');
      } catch {
        // Ignore
      }
      killTimer = setTimeout(() => {
        if (proc.exitCode === null) {
          try {
            proc.kill('SIGKILL');
          } catch {
            // Ignore
          }
        }
      }, 2000);
    }, timeoutMs);

    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        exitCode: typeof exitCode === 'number' ? exitCode : null,
        timedOut,
        durationMs: Date.now() - started,
        stdout,
        stderr,
      });
    };

    proc.stdout?.on('data', (chunk) => {
      if (stdout.length < 2 * 1024 * 1024) stdout += String(chunk);
    });
    proc.stderr?.on('data', (chunk) => {
      if (stderr.length < 2 * 1024 * 1024) stderr += String(chunk);
    });
    proc.once('error', (err) => {
      stderr += `\nERROR: ${err.message}`;
      finish(2);
    });
    proc.once('close', (code) => {
      finish(code);
    });
  });
}

/**
 * Run multi-core pure-headless Godot 4 Monte Carlo simulation fuzzing across parallel shards.
 */
export async function runSimFuzz({
  projectDir,
  scriptResPath,
  runs = 500,
  seedStart = 1,
  concurrency = 'auto',
  maxSoftlocks = 0,
  maxRuntimeErrors = 0,
  requireOutcomes = [],
  timeoutMs = DEFAULT_SIM_FUZZ_TIMEOUT_MS,
  outPath = null,
  godotBin = null,
  dryRun = false,
  spawnShardImpl = null,
  locateGodotImpl = locateGodotBinary,
} = {}) {
  if (!Number.isInteger(runs) || runs < 1 || runs > SIM_FUZZ_MAX_RUNS) {
    throw new Pilot2DError(`--runs must be an integer in [1, ${SIM_FUZZ_MAX_RUNS}]`, 2, 'USAGE_ERROR');
  }
  if (!Number.isInteger(seedStart) || seedStart < 0) {
    throw new Pilot2DError('--seed-start must be a non-negative integer', 2, 'USAGE_ERROR');
  }
  if (!Number.isInteger(maxSoftlocks) || maxSoftlocks < 0) {
    throw new Pilot2DError('--max-softlocks must be a non-negative integer', 2, 'USAGE_ERROR');
  }
  if (!Number.isInteger(maxRuntimeErrors) || maxRuntimeErrors < 0) {
    throw new Pilot2DError('--max-runtime-errors must be a non-negative integer', 2, 'USAGE_ERROR');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000) {
    throw new Pilot2DError('--timeout-ms must be an integer in [1000, 600000]', 2, 'USAGE_ERROR');
  }

  const parsedOutcomes = (requireOutcomes || []).map((entry) =>
    typeof entry === 'string' ? parseRequireOutcomeSpec(entry) : entry,
  );
  for (const req of parsedOutcomes) {
    if (!req || !isValidOutcomeName(req.name) || !Number.isInteger(req.minCount) || req.minCount < 0) {
      throw new Pilot2DError('Invalid requireOutcomes entry', 2, 'INVALID_FLAGS');
    }
  }

  const safeProject = assertSafeProjectDir(projectDir);
  const scriptInfo = validateFuzzScriptPath(safeProject, scriptResPath);
  const projectName = path.basename(safeProject);
  const effectiveConcurrency = resolveConcurrency(concurrency, runs);
  const shardPlans = partitionShards(seedStart, runs, effectiveConcurrency);
  const needsImport = !fs.existsSync(path.join(safeProject, '.godot'));

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      executed: false,
      projectName,
      script: scriptInfo.scriptResPath,
      seedStart,
      runsRequested: runs,
      concurrency: effectiveConcurrency,
      shardCount: shardPlans.length,
      needsImport,
      plannedHeadlessArgs: [
        '--headless',
        '--audio-driver', 'Dummy',
        '--path', '<project>',
        '--script', scriptInfo.scriptResPath,
        '--',
        '--pilot2d-seed-start=<S>',
        '--pilot2d-seed-count=<K>',
        '--pilot2d-fuzz-out=<shard.json>',
      ],
    };
  }

  const godotInfo = spawnShardImpl
    ? { binary: 'godot-mock', version: '4.8.mock' }
    : locateGodotImpl(godotBin);

  const startedAll = Date.now();
  const warnings = [];
  const findings = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-sim-fuzz-'));

  const shardResults = [];
  const seenSeeds = new Set();
  const duplicateSeedSet = new Set();
  const softlockSeedSet = new Set();
  const failedSeedSet = new Set();
  const outcomeCounts = Object.create(null);
  let invalidOutcomeReported = false;
  let passedRuns = 0;
  let failedRuns = 0;
  let totalSteps = 0;
  let maxSteps = 0;
  let runRuntimeErrors = 0;
  let stderrErrorLines = 0;

  try {
    // Auto-run headless import if `.godot/` is missing so class_name / autoloads resolve cleanly
    if (needsImport && !spawnShardImpl) {
      const importArgs = assertHeadlessSimFuzzArgs([
        '--headless',
        '--audio-driver', 'Dummy',
        '--path', safeProject,
        '--import',
        '--quit',
      ]);
      const imp = await runProcessWithTimeout(godotInfo.binary, importArgs, {
        timeoutMs: Math.min(timeoutMs, 45_000),
        cwd: safeProject,
      });
      if (imp.timedOut || imp.exitCode !== 0) {
        warnings.push(`Pre-fuzz headless --import exited with code ${imp.exitCode}${imp.timedOut ? ' (timeout)' : ''}`);
      }
    }

    const promises = shardPlans.map(async (plan) => {
      const shardOutFile = path.join(tmpDir, `shard-${plan.index}.json`);
      const args = assertHeadlessSimFuzzArgs([
        '--headless',
        '--audio-driver', 'Dummy',
        '--path', safeProject,
        '--script', scriptInfo.scriptResPath,
        '--',
        `--pilot2d-seed-start=${plan.seedStart}`,
        `--pilot2d-seed-count=${plan.seedCount}`,
        `--pilot2d-fuzz-out=${shardOutFile}`,
      ]);

      const procRes = spawnShardImpl
        ? await spawnShardImpl({ plan, args, shardOutFile, projectDir: safeProject, timeoutMs })
        : await runProcessWithTimeout(godotInfo.binary, args, { timeoutMs, cwd: safeProject });

      const shardErrLines = countStderrErrorLines(procRes.stderr || '');
      let parsedRuns = [];
      let parseIssue = null;
      if (fs.existsSync(shardOutFile)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(shardOutFile, 'utf8'));
          if (parsed && Array.isArray(parsed.runs)) {
            parsedRuns = parsed.runs;
          } else {
            parseIssue = `Shard ${plan.index} JSON missing "runs" array`;
          }
        } catch (err) {
          parseIssue = `Shard ${plan.index} JSON parse failed: ${err.message}`;
        }
      } else if (!procRes.timedOut) {
        parseIssue = `Shard ${plan.index} did not produce output file`;
      }

      return {
        plan,
        procRes,
        shardErrLines,
        parsedRuns,
        parseIssue,
      };
    });

    const settled = await Promise.all(promises);

    for (const s of settled) {
      stderrErrorLines += s.shardErrLines;
      shardResults.push({
        index: s.plan.index,
        seedStart: s.plan.seedStart,
        seedCount: s.plan.seedCount,
        exitCode: s.procRes.exitCode,
        timedOut: Boolean(s.procRes.timedOut),
        durationMs: Math.max(0, Math.round(s.procRes.durationMs ?? 0)),
        stderrErrorLines: s.shardErrLines,
        parsedRuns: s.parsedRuns.length,
      });

      if (s.procRes.timedOut) {
        findings.push({
          code: 'SIM_FUZZ_SHARD_INCOMPLETE',
          message: `Shard ${s.plan.index} timed out after ${timeoutMs}ms`,
        });
      }
      if (s.parseIssue) {
        findings.push({
          code: 'SIM_FUZZ_SHARD_INCOMPLETE',
          message: s.parseIssue,
        });
      }
      if (s.procRes.exitCode !== 0 && s.procRes.exitCode !== null && !s.procRes.timedOut) {
        warnings.push(`Shard ${s.plan.index} exited with status ${s.procRes.exitCode}`);
      }

      for (const r of s.parsedRuns) {
        if (!r || typeof r !== 'object' || !Number.isInteger(r.seed)) continue;
        const seed = r.seed;
        if (seed < seedStart || seed >= seedStart + runs) {
          duplicateSeedSet.add(seed);
          continue;
        }
        if (seenSeeds.has(seed)) {
          duplicateSeedSet.add(seed);
          continue;
        }
        seenSeeds.add(seed);

        const steps = Number.isInteger(r.steps) && r.steps >= 0 ? r.steps : 0;
        totalSteps += steps;
        if (steps > maxSteps) maxSteps = steps;

        const isSoftlock = Boolean(r.softlock);
        const runErrs = Number.isInteger(r.runtimeErrors) && r.runtimeErrors > 0 ? r.runtimeErrors : 0;
        runRuntimeErrors += runErrs;

        const isOk = Boolean(r.ok) && !isSoftlock && runErrs === 0;
        if (isOk) {
          passedRuns += 1;
        } else {
          failedRuns += 1;
          failedSeedSet.add(seed);
        }
        if (isSoftlock) {
          softlockSeedSet.add(seed);
        }
        if (Array.isArray(r.outcomes)) {
          for (const outName of r.outcomes) {
            if (!isValidOutcomeName(outName)) {
              if (!invalidOutcomeReported) {
                invalidOutcomeReported = true;
                findings.push({
                  code: 'SIM_FUZZ_INVALID_SHARD',
                  message: `Shard ${s.plan.index} emitted forbidden or invalid outcome name on seed ${seed}`,
                });
              }
              continue;
            }
            outcomeCounts[outName] = (outcomeCounts[outName] || 0) + 1;
          }
        }
      }
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }

  const missingSeeds = Math.max(0, runs - seenSeeds.size);
  const duplicateSeeds = duplicateSeedSet.size;
  if (missingSeeds > 0 || duplicateSeeds > 0) {
    findings.push({
      code: 'SIM_FUZZ_SHARD_INCOMPLETE',
      message: `Seed coverage mismatch: completed=${seenSeeds.size}/${runs}, missing=${missingSeeds}, duplicateOrOutOfRange=${duplicateSeeds}`,
    });
  }

  const softlocks = softlockSeedSet.size;
  if (softlocks > maxSoftlocks) {
    findings.push({
      code: 'SIM_FUZZ_SOFTLOCKS',
      message: `Softlocks (${softlocks}) exceed max allowed (${maxSoftlocks})`,
    });
  }

  const totalRuntimeErrors = runRuntimeErrors + stderrErrorLines;
  if (totalRuntimeErrors > maxRuntimeErrors) {
    findings.push({
      code: 'SIM_FUZZ_RUNTIME_ERRORS',
      message: `Runtime errors (${totalRuntimeErrors}: run=${runRuntimeErrors}, stderr=${stderrErrorLines}) exceed max allowed (${maxRuntimeErrors})`,
    });
  }

  const requiredOutcomeResults = [];
  for (const req of parsedOutcomes) {
    const actualCount = outcomeCounts[req.name] || 0;
    const reqOk = actualCount >= req.minCount;
    requiredOutcomeResults.push({
      name: req.name,
      minCount: req.minCount,
      actualCount,
      ok: reqOk,
    });
    if (!reqOk) {
      findings.push({
        code: 'SIM_FUZZ_OUTCOME_UNREACHABLE',
        message: `Required outcome "${req.name}" reached ${actualCount} time(s), below minimum ${req.minCount}`,
      });
    }
  }

  const softlockSeeds = [...softlockSeedSet].sort((a, b) => a - b).slice(0, 500);
  const failedSeeds = [...failedSeedSet].sort((a, b) => a - b).slice(0, 500);
  const sortedOutcomes = {};
  for (const key of Object.keys(outcomeCounts).sort()) {
    sortedOutcomes[key] = outcomeCounts[key];
  }

  const ok = findings.length === 0;
  const durationMs = Math.max(0, Date.now() - startedAll);
  const avgSteps = seenSeeds.size > 0 ? Number((totalSteps / seenSeeds.size).toFixed(2)) : 0;

  const report = {
    $schema: SIM_FUZZ_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    ok,
    projectName,
    script: scriptInfo.scriptResPath,
    godotVersion: godotInfo.version ? String(godotInfo.version).slice(0, 120) : null,
    seedStart,
    runsRequested: runs,
    runsCompleted: seenSeeds.size,
    concurrency: effectiveConcurrency,
    durationMs,
    limits: {
      maxSoftlocks,
      maxRuntimeErrors,
      timeoutMs,
    },
    summary: {
      passedRuns,
      failedRuns,
      softlocks,
      runtimeErrors: totalRuntimeErrors,
      stderrErrorLines,
      missingSeeds,
      duplicateSeeds,
      avgSteps,
      maxSteps,
    },
    outcomeCounts: sortedOutcomes,
    requiredOutcomes: requiredOutcomeResults,
    softlockSeeds,
    failedSeeds,
    shards: shardResults.sort((a, b) => a.index - b.index),
    findings: findings.slice(0, 500),
    warnings: warnings.slice(0, 200),
  };

  const validation = validateSimFuzzReport(report);
  if (!validation.ok) {
    throw new Pilot2DError(
      `Generated sim-fuzz-report failed schema validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'INVALID_SIM_FUZZ_REPORT',
    );
  }

  if (outPath) {
    assertNoNullByte(outPath, '--out');
    const resolvedOut = path.resolve(outPath);
    const outDir = path.dirname(resolvedOut);
    const outName = path.basename(resolvedOut);
    ensureDir(outDir);
    resolveContainedPath(outDir, outName, { mustExist: false, rejectSymlinkLeaf: true });
    writeFileContained(outDir, outName, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  return {
    ok,
    exitCode: ok ? 0 : 1,
    report,
  };
}
