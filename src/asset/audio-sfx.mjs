import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertNoNullByte,
  ensureDir,
  Pilot2DError,
  resolveContainedPath,
  spawnFileCapture,
  writeFileContained,
} from '../security/safe-io.mjs';
import { prepAudioAsset } from '../audio/prep.mjs';
import { runAudioVerify } from '../audio/verify.mjs';
import {
  AUDIO_SFX_REPORT_SCHEMA_URI,
  validateAudioSfxReport,
} from '../schema/audio-sfx.mjs';

export const AUDIO_SFX_REPORT_FILE = 'audio-sfx-report.json';
export const EARSHOT_VENV_DISPLAY_LOCATION = '~/.cache/pilot2d/earshot-venv';
export const EARSHOT_INSTALL_CMD =
  'uv venv ~/.cache/pilot2d/earshot-venv && uv pip install --python ~/.cache/pilot2d/earshot-venv "earshot @ git+https://github.com/Leonxlnx/earshot"';
export const MAX_SFX_PROMPT_LENGTH = 500;
export const MIN_SFX_COUNT = 1;
export const MAX_SFX_COUNT = 5;

const ALLOWED_SFX_EXTS = new Set(['.wav', '.ogg']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function getEarshotVenvDir() {
  return path.join(os.homedir(), '.cache', 'pilot2d', 'earshot-venv');
}

export function getEarshotVenvBinPath() {
  const binName = process.platform === 'win32' ? 'earshot.exe' : 'earshot';
  const binDir = process.platform === 'win32' ? 'Scripts' : 'bin';
  return path.join(getEarshotVenvDir(), binDir, binName);
}

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findBinaryOnPath(binName) {
  const pathEnv = process.env.PATH || '';
  if (!pathEnv) return null;
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, binName + ext);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Resolve `earshot` binary in priority order:
 *   1. `--earshot-bin` / `PILOT2D_EARSHOT_BIN`
 *   2. `earshot` on `PATH`
 *   3. Isolated `~/.cache/pilot2d/earshot-venv/bin/earshot`
 * Performs zero subprocess spawns.
 */
export function resolveEarshotBinary(earshotBin = null) {
  const override = earshotBin ?? process.env.PILOT2D_EARSHOT_BIN ?? null;
  if (override !== null && String(override).trim().length > 0) {
    const raw = String(override).trim();
    assertNoNullByte(raw, '--earshot-bin');
    const isPathLike = raw.includes('/') || raw.includes('\\') || path.isAbsolute(raw);
    if (isPathLike) {
      const resolved = path.resolve(raw);
      if (isExecutableFile(resolved)) {
        return {
          installed: true,
          binary: resolved,
          displayBinary: path.basename(resolved),
          source: 'override',
          location: EARSHOT_VENV_DISPLAY_LOCATION,
        };
      }
      return {
        installed: false,
        binary: null,
        displayBinary: null,
        source: 'none',
        location: EARSHOT_VENV_DISPLAY_LOCATION,
      };
    }
    const found = findBinaryOnPath(raw);
    if (found) {
      return {
        installed: true,
        binary: found,
        displayBinary: path.basename(found),
        source: 'override',
        location: EARSHOT_VENV_DISPLAY_LOCATION,
      };
    }
    return {
      installed: false,
      binary: null,
      displayBinary: null,
      source: 'none',
      location: EARSHOT_VENV_DISPLAY_LOCATION,
    };
  }

  const onPath = findBinaryOnPath('earshot');
  if (onPath) {
    return {
      installed: true,
      binary: onPath,
      displayBinary: 'earshot',
      source: 'path',
      location: EARSHOT_VENV_DISPLAY_LOCATION,
    };
  }

  const venvBin = getEarshotVenvBinPath();
  if (isExecutableFile(venvBin)) {
    return {
      installed: true,
      binary: venvBin,
      displayBinary: '~/.cache/pilot2d/earshot-venv/bin/earshot',
      source: 'venv',
      location: EARSHOT_VENV_DISPLAY_LOCATION,
    };
  }

  return {
    installed: false,
    binary: null,
    displayBinary: null,
    source: 'none',
    location: EARSHOT_VENV_DISPLAY_LOCATION,
  };
}

/**
 * Read-only probe for `pilot2d doctor` (zero subprocess spawns, zero host path leaks).
 */
export function probeEarshot() {
  const info = resolveEarshotBinary();
  return {
    installed: info.installed,
    binary: info.displayBinary,
    location: EARSHOT_VENV_DISPLAY_LOCATION,
  };
}

/**
 * Validate SFX prompt (non-empty 1..500 chars, no NUL/control characters).
 */
export function validateSfxPrompt(prompt) {
  if (typeof prompt !== 'string') {
    throw new Pilot2DError('Invalid --prompt: expected non-empty string (1..500 chars)', 2, 'USAGE_ERROR');
  }
  if (CONTROL_CHAR_RE.test(prompt)) {
    throw new Pilot2DError('Invalid --prompt: contains disallowed NUL or control character', 2, 'USAGE_ERROR');
  }
  const trimmed = prompt.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_SFX_PROMPT_LENGTH) {
    throw new Pilot2DError(
      `Invalid --prompt: length must be in [1, ${MAX_SFX_PROMPT_LENGTH}] characters`,
      2,
      'USAGE_ERROR',
    );
  }
  return trimmed;
}

function validateSfxOutPath(outPath) {
  assertNoNullByte(outPath, '--out');
  const raw = String(outPath);
  if (raw.includes('..') && raw.split(/[\\/]+/).includes('..')) {
    throw new Pilot2DError(
      'Path containment violation: parent traversal is not allowed in --out',
      2,
      'SYMLINK_ESCAPE',
    );
  }

  const ext = path.extname(raw).toLowerCase();
  if (!ALLOWED_SFX_EXTS.has(ext)) {
    throw new Pilot2DError(
      `Unsupported --out extension "${ext || '(none)'}"; expected .wav or .ogg`,
      2,
      'INVALID_EXTENSION',
    );
  }

  // If relative, inspect every existing segment from cwd for symlinks
  if (!path.isAbsolute(raw)) {
    const segments = raw.split(/[\\/]+/).filter((s) => s.length > 0 && s !== '.');
    let cursor = process.cwd();
    for (const seg of segments) {
      cursor = path.join(cursor, seg);
      try {
        const st = fs.lstatSync(cursor);
        if (st.isSymbolicLink()) {
          throw new Pilot2DError(
            'Path containment violation: refusing symlink in --out path',
            2,
            'SYMLINK_ESCAPE',
          );
        }
      } catch (err) {
        if (err instanceof Pilot2DError) throw err;
        if (err?.code === 'ENOENT') break;
        throw new Pilot2DError(`Cannot inspect --out (${err?.code || 'unknown'})`, 2, 'SYMLINK_ESCAPE');
      }
    }
  }

  const resolvedOut = path.resolve(raw);
  const parentDir = path.dirname(resolvedOut);
  const isMacSystemRootLink = process.platform === 'darwin' && (
    parentDir === '/tmp' || parentDir === '/var' || parentDir === '/etc'
  );
  // Check leaf & immediate parent directory for symlink escapes (avoids macOS /tmp, /var, /etc root aliases)
  for (const candidate of isMacSystemRootLink ? [resolvedOut] : [parentDir, resolvedOut]) {
    try {
      const st = fs.lstatSync(candidate);
      if (st.isSymbolicLink()) {
        throw new Pilot2DError(
          'Path containment violation: refusing symlink for --out',
          2,
          'SYMLINK_ESCAPE',
        );
      }
    } catch (err) {
      if (err instanceof Pilot2DError) throw err;
      if (err?.code !== 'ENOENT') {
        throw new Pilot2DError(`Cannot inspect --out (${err?.code || 'unknown'})`, 2, 'SYMLINK_ESCAPE');
      }
    }
  }

  return {
    resolvedOut,
    outDir: path.dirname(resolvedOut),
    outName: path.basename(resolvedOut),
    stem: path.basename(resolvedOut, path.extname(resolvedOut)),
    ext,
  };
}

function buildExpectedOutputNames(stem, ext, count) {
  if (count === 1) return [`${stem}${ext}`];
  return Array.from({ length: count }, (_, i) => `${stem}_${i + 1}${ext}`);
}

function scrubHostPaths(text) {
  return String(text ?? '')
    .replaceAll(os.homedir(), '~')
    .replace(/\/Users\/[^/\s]+/g, '~')
    .replace(/\/home\/[^/\s]+/g, '~');
}

function mergeAudioManifestEntry(outDir, entry) {
  let manifest = {
    schema: 'pilot2d://schemas/audio-manifest/v1',
    items: [],
  };
  const manifestPath = resolveContainedPath(outDir, 'audio-manifest.json', {
    mustExist: false,
    rejectSymlinkLeaf: true,
  });
  try {
    const st = fs.lstatSync(manifestPath);
    if (st.isFile()) {
      const existing = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (existing && Array.isArray(existing.items)) {
        manifest = existing;
      }
    }
  } catch {
    // Initialize fresh manifest
  }
  const idx = manifest.items.findIndex((it) => it.outputFile === entry.outputFile);
  if (idx >= 0) {
    manifest.items[idx] = entry;
  } else {
    manifest.items.push(entry);
  }
  manifest.items.sort((a, b) => a.outputFile.localeCompare(b.outputFile));
  writeFileContained(outDir, 'audio-manifest.json', JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

/**
 * Thin zero-dep adapter for `Leonxlnx/earshot` SFX generation (`pilot2d audio sfx`).
 * Chains existing `audio prep` and `audio verify` by default unless disabled via `--no-prep` / `--no-verify`.
 */
export function runAudioSfx({
  prompt,
  outPath,
  count = 1,
  noPrep = false,
  noVerify = false,
  earshotBin = null,
  dryRun = false,
  spawnImpl = spawnFileCapture,
} = {}) {
  const safePrompt = validateSfxPrompt(prompt);
  if (!Number.isInteger(count) || count < MIN_SFX_COUNT || count > MAX_SFX_COUNT) {
    throw new Pilot2DError(
      `Invalid --count: expected integer in [${MIN_SFX_COUNT}, ${MAX_SFX_COUNT}]`,
      2,
      'USAGE_ERROR',
    );
  }
  const outInfo = validateSfxOutPath(outPath);
  const prepEnabled = !noPrep;
  const verifyEnabled = !noVerify;
  const expectedFiles = buildExpectedOutputNames(outInfo.stem, outInfo.ext, count);
  const redactedArgs = ['make', safePrompt, '-o', outInfo.outName, ...(count > 1 ? ['--count', String(count)] : [])];
  const earshotInfo = resolveEarshotBinary(earshotBin);

  if (dryRun) {
    const report = {
      $schema: AUDIO_SFX_REPORT_SCHEMA_URI,
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      ok: true,
      dryRun: true,
      prompt: safePrompt,
      count,
      earshot: {
        installed: earshotInfo.installed,
        binary: earshotInfo.displayBinary,
        source: earshotInfo.source,
        location: earshotInfo.location,
      },
      earshotArgs: redactedArgs,
      prepEnabled,
      verifyEnabled,
      outputFiles: expectedFiles,
      preparedFiles: [],
      verifiedFiles: [],
      findings: [],
      summary: {
        generatedCount: 0,
        preparedCount: 0,
        verifiedPassed: 0,
        verifiedFailed: 0,
        errorCount: 0,
      },
      reportFile: AUDIO_SFX_REPORT_FILE,
    };
    const validation = validateAudioSfxReport(report);
    if (!validation.ok) {
      throw new Pilot2DError(
        `Generated audio-sfx-report failed schema validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
        2,
        'INVALID_AUDIO_SFX_REPORT',
      );
    }
    return { ok: true, exitCode: 0, report };
  }

  if (!earshotInfo.installed || !earshotInfo.binary) {
    throw new Pilot2DError(
      `earshot binary not found. Install into an isolated venv (pilot2d never auto-downloads 350MB):\n  ${EARSHOT_INSTALL_CMD}`,
      2,
      'EARSHOT_NOT_INSTALLED',
    );
  }

  ensureDir(outInfo.outDir);
  for (const name of [...expectedFiles, outInfo.outName, AUDIO_SFX_REPORT_FILE]) {
    resolveContainedPath(outInfo.outDir, name, { mustExist: false, rejectSymlinkLeaf: true });
  }

  const execArgs = ['make', safePrompt, '-o', outInfo.resolvedOut, ...(count > 1 ? ['--count', String(count)] : [])];
  const proc = spawnImpl(earshotInfo.binary, execArgs, { timeout: 180_000 });
  if (proc?.error) {
    throw new Pilot2DError(
      `Failed to execute earshot: ${scrubHostPaths(proc.error.message)}`,
      2,
      'EARSHOT_FAILED',
    );
  }
  if (proc?.status !== 0) {
    const detail = scrubHostPaths((proc?.stderr || proc?.stdout || '').trim()).slice(0, 400);
    throw new Pilot2DError(
      `earshot exited with code ${proc?.status}${detail ? `: ${detail}` : ''}`,
      2,
      'EARSHOT_FAILED',
    );
  }

  // Collect generated output files safely (reject any symlink outputs)
  const candidates = count === 1 ? [outInfo.outName] : expectedFiles;
  const generatedFiles = [];
  for (const name of candidates) {
    const full = path.join(outInfo.outDir, name);
    let st;
    try {
      st = fs.lstatSync(full);
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      throw new Pilot2DError(`Cannot inspect generated file "${name}"`, 2, 'IO_ERROR');
    }
    if (st.isSymbolicLink()) {
      throw new Pilot2DError(
        `Path containment violation: refusing symlink output "${name}"`,
        2,
        'SYMLINK_ESCAPE',
      );
    }
    if (st.isFile()) {
      generatedFiles.push(name);
    }
  }
  // If count > 1 and tool emitted single base file instead of numbered variants, check base file
  if (generatedFiles.length === 0 && count > 1) {
    const fallbackFull = path.join(outInfo.outDir, outInfo.outName);
    try {
      const st = fs.lstatSync(fallbackFull);
      if (st.isSymbolicLink()) {
        throw new Pilot2DError(
          `Path containment violation: refusing symlink output "${outInfo.outName}"`,
          2,
          'SYMLINK_ESCAPE',
        );
      }
      if (st.isFile()) generatedFiles.push(outInfo.outName);
    } catch (err) {
      if (err instanceof Pilot2DError) throw err;
    }
  }

  if (generatedFiles.length === 0) {
    throw new Pilot2DError(
      'earshot exited 0 but produced none of the expected output audio files',
      2,
      'EARSHOT_NO_OUTPUT',
    );
  }

  const preparedFiles = [];
  if (prepEnabled) {
    const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-sfx-prep-'));
    try {
      const format = outInfo.ext.slice(1);
      for (const name of generatedFiles) {
        const inputAbs = resolveContainedPath(outInfo.outDir, name, {
          mustExist: true,
          rejectSymlinkLeaf: true,
        });
        const { entry } = prepAudioAsset({
          inputPath: inputAbs,
          role: 'sfx',
          outDir: stageDir,
          format,
        });
        const stagedAbs = resolveContainedPath(stageDir, entry.outputFile, {
          mustExist: true,
          rejectSymlinkLeaf: true,
        });
        const buf = fs.readFileSync(stagedAbs);
        writeFileContained(outInfo.outDir, name, buf);
        mergeAudioManifestEntry(outInfo.outDir, {
          ...entry,
          inputFile: name,
          outputFile: name,
        });
        preparedFiles.push(name);
      }
    } finally {
      try {
        fs.rmSync(stageDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  }

  const verifiedFiles = [];
  const findings = [];
  let verifiedPassed = 0;
  let verifiedFailed = 0;

  if (verifyEnabled) {
    for (const name of generatedFiles) {
      const fileAbs = resolveContainedPath(outInfo.outDir, name, {
        mustExist: true,
        rejectSymlinkLeaf: true,
      });
      const vRes = runAudioVerify({ inputPath: fileAbs });
      const entry = vRes.report.files[0];
      const errors = entry ? [...entry.errors] : [];
      verifiedFiles.push({
        file: name,
        ok: vRes.ok,
        errors,
      });
      if (vRes.ok) {
        verifiedPassed += 1;
      } else {
        verifiedFailed += 1;
        for (const f of vRes.report.findings) {
          findings.push({
            code: f.code,
            file: name,
            message: scrubHostPaths(f.message),
          });
        }
      }
    }
  }

  const ok = findings.length === 0;
  const report = {
    $schema: AUDIO_SFX_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    ok,
    dryRun: false,
    prompt: safePrompt,
    count,
    earshot: {
      installed: true,
      binary: earshotInfo.displayBinary,
      source: earshotInfo.source,
      location: earshotInfo.location,
    },
    earshotArgs: redactedArgs,
    prepEnabled,
    verifyEnabled,
    outputFiles: generatedFiles,
    preparedFiles,
    verifiedFiles,
    findings: findings.slice(0, 200),
    summary: {
      generatedCount: generatedFiles.length,
      preparedCount: preparedFiles.length,
      verifiedPassed,
      verifiedFailed,
      errorCount: findings.length,
    },
    reportFile: AUDIO_SFX_REPORT_FILE,
  };

  const validation = validateAudioSfxReport(report);
  if (!validation.ok) {
    throw new Pilot2DError(
      `Generated audio-sfx-report failed schema validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'INVALID_AUDIO_SFX_REPORT',
    );
  }

  writeFileContained(outInfo.outDir, AUDIO_SFX_REPORT_FILE, JSON.stringify(report, null, 2) + '\n', 'utf8');

  return {
    ok,
    exitCode: ok ? 0 : 1,
    report,
  };
}
