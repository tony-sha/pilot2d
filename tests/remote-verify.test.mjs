import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_REMOTE_RENDERING_DRIVERS,
  ALLOWED_SYNC_MODES,
  assertLocalGuiAllowed,
  buildOverrideCfgContent,
  buildPreflightGdScript,
  buildRemoteProbePowerShell,
  buildRemoteVerifyPowerShell,
  buildTarBuffer,
  classifyGodotStderrErrors,
  computeDeltaSyncPlan,
  DEFAULT_REMOTE_GODOT_DIR,
  DEFAULT_REMOTE_VERIFY_BUSY_PROCS,
  DEFAULT_REMOTE_WORK_ROOT,
  MAX_TAR_HEADERS,
  mergeSessionTelemetry,
  parsePaxHeaders,
  parsePreflightDiagnostics,
  parseTarBuffer,
  partitionReplaySessions,
  probeRemoteGodot,
  quoteWinArg,
  sanitizeProjectSlug,
  scanLocalProjectForSync,
  validatePulledArtifactEntries,
  verifyGodot4Remote,
} from '../src/index.mjs';
import {
  validateRemoteGodotBin,
  validateRemoteWindowsDir,
} from '../src/drivers/godot4-remote.mjs';
import { runDoctor } from '../src/env/doctor.mjs';
import { scaffoldProject } from '../src/init/scaffold.mjs';
import { createImage, encodePng, fillRect } from '../src/imaging/png.mjs';
import { validateTelemetry } from '../src/schema/telemetry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '../bin/pilot2d.mjs');
const HOST_HOME_PREFIX = '/Use' + 'rs/';

function runCli(args, envExtra = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    shell: false,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, ...envExtra },
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function hasLocalGodot() {
  const candidates = (typeof process.env.PILOT2D_GODOT_BIN === 'string' && process.env.PILOT2D_GODOT_BIN.length > 0)
    ? [process.env.PILOT2D_GODOT_BIN]
    : ['/Applications/Godot.app/Contents/MacOS/Godot', '/opt/homebrew/bin/godot', 'godot'];
  for (const c of candidates) {
    if (c.startsWith('/') && !fs.existsSync(c)) continue;
    const r = spawnSync(c, ['--version'], { shell: false, encoding: 'utf8', timeout: 5000 });
    if (!r.error && r.status === 0) return true;
  }
  return false;
}

function makeMockChildProcess({ onStdinEnd, stdoutBuffer = null, stderrText = '', exitCode = 0 }) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};

  const stdinChunks = [];
  child.stdin.on('data', (chunk) => stdinChunks.push(Buffer.from(chunk)));
  child.stdin.on('finish', () => {
    const received = Buffer.concat(stdinChunks);
    if (onStdinEnd) onStdinEnd(received);
    queueMicrotask(() => {
      if (stderrText) child.stderr.write(stderrText);
      child.stderr.end();
      if (stdoutBuffer) child.stdout.write(stdoutBuffer);
      child.stdout.end();
      child.emit('close', exitCode);
    });
  });

  if (!onStdinEnd) {
    queueMicrotask(() => {
      if (stderrText) child.stderr.write(stderrText);
      child.stderr.end();
      if (stdoutBuffer) child.stdout.write(stdoutBuffer);
      child.stdout.end();
      child.emit('close', exitCode);
    });
  }

  return child;
}

function decodeEncodedCommandFromSshArgs(sshArgs) {
  const idx = sshArgs.indexOf('-EncodedCommand');
  assert.ok(idx >= 0 && sshArgs[idx + 1], `Missing -EncodedCommand in sshArgs: ${sshArgs.join(' ')}`);
  return Buffer.from(sshArgs[idx + 1], 'base64').toString('utf16le');
}

function makeStylizedFrame(variant = 0) {
  // Neutral dark noir slate background + crisp warm ivory panel (high contrast & palette-compliant)
  const img = createImage(1920, 1080, [20, 22, 26, 255]);
  // Subtle structural bands so variance is comfortably above nonBlankMinVariance
  fillRect(img, 0, 0, 1920, 120, [14, 15, 19, 255]);
  fillRect(img, 0, 960, 1920, 120, [14, 15, 19, 255]);

  if (variant % 2 === 0) {
    fillRect(img, 240, 180, 1440, 680, [42, 44, 50, 255]);
    fillRect(img, 580, 280, 760, 460, [224, 219, 208, 255]);
    fillRect(img, 620, 320, 300, 180, [28, 30, 36, 255]);
    // Subtle crimson accent inside palette envelope
    fillRect(img, 960, 560, 160, 90, [168, 42, 46, 255]);
  } else {
    // Distinct layout for continueFrom frameDiffRatio >= 0.08
    fillRect(img, 180, 150, 1560, 740, [218, 212, 200, 255]);
    fillRect(img, 260, 210, 640, 560, [24, 26, 32, 255]);
    fillRect(img, 1040, 240, 580, 440, [36, 38, 44, 255]);
    fillRect(img, 1080, 300, 240, 120, [214, 174, 72, 255]);
  }

  return encodePng(img);
}

// ---------------------------------------------------------------------------
// Shared godot4-common helpers
// ---------------------------------------------------------------------------

test('godot4-common exports shared helpers and validates remote telemetry schema', () => {
  assert.equal(DEFAULT_REMOTE_WORK_ROOT, 'D:\\Pilot2DWork');
  assert.equal(DEFAULT_REMOTE_GODOT_DIR, 'D:\\DevTools\\Godot');
  assert.deepEqual(ALLOWED_SYNC_MODES, ['delta', 'full']);
  assert.deepEqual(ALLOWED_REMOTE_RENDERING_DRIVERS, ['auto', 'vulkan', 'd3d12', 'opengl3']);
  assert.ok(DEFAULT_REMOTE_VERIFY_BUSY_PROCS.includes('Godot*'));
  assert.ok(DEFAULT_REMOTE_VERIFY_BUSY_PROCS.includes('UnrealEditor*'));

  // buildOverrideCfgContent accepts both positional and object args
  const ovObj = buildOverrideCfgContent({ width: 1920, height: 1080 });
  assert.match(ovObj, /window\/size\/viewport_width=1920/);
  assert.match(ovObj, /window\/size\/no_focus=true/);
  assert.match(ovObj, /window\/size\/hidden=true/);

  // buildPreflightGdScript
  const pfGd = buildPreflightGdScript();
  assert.match(pfGd, /PILOT2D_PREFLIGHT_CHECKED=/);
  assert.match(pfGd, /--pilot2d-list=/);

  // parsePreflightDiagnostics
  const okPf = parsePreflightDiagnostics('PILOT2D_PREFLIGHT_CHECKED=4\n', '', 0);
  assert.equal(okPf.ok, true);
  assert.equal(okPf.checkedFiles, 4);
  assert.deepEqual(okPf.errors, []);

  const badPf = parsePreflightDiagnostics('PILOT2D_PREFLIGHT_CHECKED=4\n', 'SCRIPT ERROR: Parse Error: Expected ")"\n', 0);
  assert.equal(badPf.ok, false);
  assert.ok(badPf.errors.some((e) => /Parse Error/.test(e)));

  // classifyGodotStderrErrors ignores PILOT2D_RUNTIME_ERROR already counted in JSON
  const cls = classifyGodotStderrErrors(
    'SCRIPT ERROR: Bad ref\nPILOT2D_RUNTIME_ERROR: dup\nWARNING: unused var\n',
    'ERROR: Crash log\n',
  );
  assert.equal(cls.errors.length, 2);
  assert.equal(cls.warnings, 1);

  // sanitizeProjectSlug
  assert.equal(sanitizeProjectSlug('/tmp/My Game Project!'), 'my-game-project');
  assert.equal(sanitizeProjectSlug('/tmp/---'), 'project');

  // mergeSessionTelemetry + telemetry schema with & without `remote`
  const replay = {
    seed: 7,
    resolution: [1920, 1080],
    fixedFps: 60,
    warmupFrames: 12,
    checkpoints: [{ id: 'cp1', capture: '01.png' }],
  };
  const mergedLocal = mergeSessionTelemetry({
    replay,
    warmupFrames: 12,
    engineVersion: 'godot-4.8',
    sessionResults: [{
      telemetry: {
        engineVersion: 'godot-4.8',
        startupMs: 500,
        runtimeErrors: 0,
        avgFps: 60,
        onePercentLowFps: 58,
        maxDrawCalls: 25,
        checkpoints: [{ id: 'cp1', frameFile: '01.png', frameIndex: 15, avgFps: 60, drawCalls: 25, errors: 0 }],
      },
      detectedErrs: [],
    }],
  });
  assert.equal(mergedLocal.ok, true);
  assert.equal(mergedLocal.telemetry.remote, undefined);
  assert.equal(validateTelemetry(mergedLocal.telemetry).ok, true);

  // Reject invalid remote fields in telemetry schema
  assert.equal(validateTelemetry({
    ...mergedLocal.telemetry,
    remote: {
      mode: 'remote-gpu',
      hostAlias: 'gpu-box',
      gpuName: 'GeForce RTX 5060',
      renderingDriver: 'vulkan',
      syncMode: 'delta',
      filesUploaded: 3,
      filesDeleted: 1,
      bytesTransferred: 1024,
      syncMs: 120.5,
      remoteRunMs: 900.2,
      pullMs: 85.1,
    },
  }).ok, true);

  assert.equal(validateTelemetry({
    ...mergedLocal.telemetry,
    remote: {
      mode: 'remote-gpu',
      hostAlias: 'bad;host',
      syncMode: 'delta',
      filesUploaded: 0,
      filesDeleted: 0,
      bytesTransferred: 0,
      syncMs: 0,
      remoteRunMs: 0,
      pullMs: 0,
    },
  }).ok, false);

  assert.equal(validateTelemetry({
    ...mergedLocal.telemetry,
    remote: {
      mode: 'remote-gpu',
      hostAlias: 'gpu-box',
      gpuName: 'C:\\leak\\path',
      syncMode: 'delta',
      filesUploaded: 0,
      filesDeleted: 0,
      bytesTransferred: 0,
      syncMs: 0,
      remoteRunMs: 0,
      pullMs: 0,
    },
  }).ok, false);

  assert.equal(validateTelemetry({
    ...mergedLocal.telemetry,
    remote: {
      mode: 'remote-gpu',
      hostAlias: 'gpu-box',
      syncMode: 'delta',
      filesUploaded: 0,
      filesDeleted: 0,
      bytesTransferred: 0,
      syncMs: 0,
      remoteRunMs: 0,
      pullMs: 0,
      extraUnknown: true,
    },
  }).ok, false);
});

// ---------------------------------------------------------------------------
// R1: macOS Fail-Closed Local GUI Guard
// ---------------------------------------------------------------------------

test('R1: assertLocalGuiAllowed blocks darwin by default and honors opt-in / non-darwin', () => {
  assert.throws(
    () => assertLocalGuiAllowed({ allowLocalGui: false, platform: 'darwin', env: {} }),
    (err) => err.exitCode === 2 && err.code === 'LOCAL_GUI_BLOCKED_ON_MACOS',
  );
  assert.doesNotThrow(() => assertLocalGuiAllowed({ allowLocalGui: true, platform: 'darwin', env: {} }));
  assert.doesNotThrow(() => assertLocalGuiAllowed({ allowLocalGui: false, platform: 'darwin', env: { PILOT2D_ALLOW_LOCAL_GUI: '1' } }));
  assert.doesNotThrow(() => assertLocalGuiAllowed({ allowLocalGui: false, platform: 'linux', env: {} }));
  assert.doesNotThrow(() => assertLocalGuiAllowed({ allowLocalGui: false, platform: 'win32', env: {} }));
});

test('R1: CLI verify on macOS fails closed with exit 2 LOCAL_GUI_BLOCKED_ON_MACOS and leaves override.cfg untouched', () => {
  if (process.platform !== 'darwin') return;
  const root = makeTempDir('pilot2d-r1-');
  try {
    const proj = path.join(root, 'game');
    scaffoldProject({ targetDir: proj, template: 'godot4-2d' });
    const origOverride = '[application]\nconfig/description="do-not-touch"\n';
    fs.writeFileSync(path.join(proj, 'override.cfg'), origOverride, 'utf8');

    const res = runCli([
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--out', path.join(root, 'out'),
      '--driver', 'godot4',
      '--json',
    ], { PILOT2D_ALLOW_LOCAL_GUI: '' });

    assert.equal(res.status, 2, res.stdout + res.stderr);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, 'LOCAL_GUI_BLOCKED_ON_MACOS');
    assert.equal(fs.readFileSync(path.join(proj, 'override.cfg'), 'utf8'), origOverride);
    assert.equal(fs.existsSync(path.join(root, 'out')), false);

    // --allow-local-gui with nonexistent binary unlocks guard without launching real Godot
    const unlockRes = runCli([
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--out', path.join(root, 'out2'),
      '--driver', 'godot4',
      '--allow-local-gui',
      '--godot-bin', '/nonexistent/godot',
      '--json',
    ], { PILOT2D_ALLOW_LOCAL_GUI: '' });

    assert.equal(unlockRes.status, 2, unlockRes.stdout + unlockRes.stderr);
    const unlockPayload = JSON.parse(unlockRes.stdout);
    assert.equal(unlockPayload.ok, false);
    assert.equal(unlockPayload.error.code, 'GODOT_NOT_FOUND');
    assert.equal(fs.readFileSync(path.join(proj, 'override.cfg'), 'utf8'), origOverride);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// R2: Local Pure-Headless --preflight-only
// ---------------------------------------------------------------------------

test('R2: verify --preflight-only runs pure headless positive and negative syntax checks with zero override.cfg writes', { skip: !hasLocalGodot() }, () => {
  const root = makeTempDir('pilot2d-r2-');
  try {
    const proj = path.join(root, 'game');
    scaffoldProject({ targetDir: proj, template: 'godot4-2d' });
    const origOverride = '[application]\nconfig/description="untouched"\n';
    fs.writeFileSync(path.join(proj, 'override.cfg'), origOverride, 'utf8');

    // Positive: clean scaffolded project -> exit 0
    const okRes = runCli([
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--art-bible', path.join(proj, 'pilot2d/demo-art-bible.json'),
      '--preflight-only',
      '--json',
    ], { PILOT2D_ALLOW_LOCAL_GUI: '' });

    assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);
    const okPayload = JSON.parse(okRes.stdout);
    assert.equal(okPayload.ok, true);
    assert.equal(okPayload.mode, 'preflight-only');
    assert.ok(okPayload.preflight.checkedFiles > 0);
    assert.deepEqual(okPayload.preflight.errors, []);
    assert.equal(fs.readFileSync(path.join(proj, 'override.cfg'), 'utf8'), origOverride);

    // Negative: injected GDScript syntax error -> exit 1 with diagnostics
    fs.writeFileSync(path.join(proj, 'scripts/broken_syntax.gd'), 'extends Node\nfunc bad(:\n\tvar x =\n', 'utf8');
    const badRes = runCli([
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--preflight-only',
      '--json',
    ], { PILOT2D_ALLOW_LOCAL_GUI: '' });

    assert.equal(badRes.status, 1, badRes.stdout + badRes.stderr);
    const badPayload = JSON.parse(badRes.stdout);
    assert.equal(badPayload.ok, false);
    assert.equal(badPayload.mode, 'preflight-only');
    assert.ok(badPayload.failures.some((f) => /Parse Error|SCRIPT ERROR/i.test(f)));
    assert.equal(fs.readFileSync(path.join(proj, 'override.cfg'), 'utf8'), origOverride);

    // Missing Godot binary -> exit 2
    const missRes = runCli([
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--preflight-only',
      '--godot-bin', '/nonexistent/godot',
      '--json',
    ]);
    assert.equal(missRes.status, 2);
    assert.equal(JSON.parse(missRes.stdout).error.code, 'GODOT_NOT_FOUND');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// R3: SHA-256 Delta Sync, Managed-Only Delete, Symlink Escape & --dry-run
// ---------------------------------------------------------------------------

test('R3: scanLocalProjectForSync excludes noise, computes SHA-256, and rejects symlink escapes', () => {
  const root = makeTempDir('pilot2d-r3-scan-');
  try {
    const proj = path.join(root, 'MyDemo');
    scaffoldProject({ targetDir: proj, template: 'godot4-2d' });
    fs.mkdirSync(path.join(proj, '.godot/imported'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.godot/imported/cache.bin'), 'ignore');
    fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.git/HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(path.join(proj, '.pilot2d-run'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.pilot2d-run/old.json'), '{}');
    fs.writeFileSync(path.join(proj, '.DS_Store'), 'x');
    fs.writeFileSync(path.join(proj, 'Thumbs.db'), 'y');

    const manifest1 = scanLocalProjectForSync(proj);
    assert.equal(manifest1.projectSlug, 'mydemo');
    assert.ok(manifest1.files['project.godot']);
    assert.equal(manifest1.files['.godot/imported/cache.bin'], undefined);
    assert.equal(manifest1.files['.git/HEAD'], undefined);
    assert.equal(manifest1.files['.pilot2d-run/old.json'], undefined);
    assert.equal(manifest1.files['.DS_Store'], undefined);
    assert.equal(manifest1.files['Thumbs.db'], undefined);

    // Delta sync plan: identical remote -> 0 uploads, 0 deletes
    const noopPlan = computeDeltaSyncPlan(manifest1, { ...manifest1, hasGodotImported: true }, 'delta');
    assert.equal(noopPlan.filesUploaded, 0);
    assert.equal(noopPlan.filesDeleted, 0);
    assert.equal(noopPlan.needsImport, false);

    // Modify one script + add stale tracked file + inject unmanaged/protected paths
    const modifiedFiles = {
      ...manifest1.files,
      'project.godot': { sha256: '0'.repeat(64), size: 999 },
      'scripts/removed_old.gd': { sha256: 'a'.repeat(64), size: 50 },
      '.godot/imported/keep.ctex': { sha256: 'b'.repeat(64), size: 12 },
      '../escape.gd': { sha256: 'c'.repeat(64), size: 12 },
    };
    const deltaPlan = computeDeltaSyncPlan(
      manifest1,
      { files: modifiedFiles, assetDigest: manifest1.assetDigest, hasGodotImported: true },
      'delta',
    );
    assert.deepEqual(deltaPlan.toUpload, ['project.godot']);
    assert.deepEqual(deltaPlan.toDelete, ['scripts/removed_old.gd']);
    assert.ok(!deltaPlan.toDelete.some((p) => p.startsWith('.godot/')));
    assert.ok(!deltaPlan.toDelete.some((p) => p.includes('..')));

    // Full sync uploads all local files and still deletes only managed stale files
    const fullPlan = computeDeltaSyncPlan(
      manifest1,
      { files: modifiedFiles, assetDigest: manifest1.assetDigest, hasGodotImported: true },
      'full',
    );
    assert.equal(fullPlan.filesUploaded, manifest1.fileCount);
    assert.deepEqual(fullPlan.toDelete, ['scripts/removed_old.gd']);
    assert.equal(fullPlan.needsImport, true);

    // Symlink escape rejected fail-closed
    const secretFile = path.join(root, 'secret.txt');
    fs.writeFileSync(secretFile, 'top-secret');
    fs.symlinkSync(secretFile, path.join(proj, 'escape-link.txt'));
    assert.throws(
      () => scanLocalProjectForSync(proj),
      (err) => err.exitCode === 2 && err.code === 'SYMLINK_ESCAPE',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R3: verify --host test-gpu --dry-run returns complete deterministic plan with 0 SSH calls', () => {
  const root = makeTempDir('pilot2d-r3-dry-');
  try {
    const proj = path.join(root, 'sample-game');
    scaffoldProject({ targetDir: proj, template: 'godot4-2d' });
    const res = runCli([
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--art-bible', path.join(proj, 'pilot2d/demo-art-bible.json'),
      '--out', path.join(root, 'out'),
      '--host', 'test-gpu',
      '--sync-mode', 'delta',
      '--remote-rendering-driver', 'vulkan',
      '--dry-run',
      '--json',
    ]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.dryRun, true);
    assert.equal(payload.mode, 'remote-gpu');
    assert.equal(payload.host, 'test-gpu');
    assert.equal(payload.remoteDir, 'D:\\Pilot2DWork\\sample-game');
    assert.equal(payload.remoteRenderingDriver, 'vulkan');
    assert.ok(payload.checkedPatterns.includes('Godot*'));
    assert.ok(payload.syncPlan.filesToUpload > 0);
    assert.equal(payload.syncPlan.filesToDelete, 0);
    assert.ok(payload.sessionsPlanned > 0);
    assert.ok(payload.verifyEncodedCommandBytes > 100);
    assert.equal(fs.existsSync(path.join(root, 'out')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// R4: GPU Busy Guard, Missing Godot, Remote Doctor & Hostile Flag Rejection
// ---------------------------------------------------------------------------

test('R4: probeRemoteGodot & runDoctor enforce REMOTE_GPU_BUSY, --allow-busy, and REMOTE_GODOT_NOT_FOUND', () => {
  // 1. Busy GPU fails closed (exit 1 REMOTE_GPU_BUSY)
  const busyExec = (bin, args) => {
    const ps = decodeEncodedCommandFromSshArgs(args);
    if (ps.includes('Get-Process')) {
      return '["Godot_v4.8-stable_win64"]';
    }
    throw new Error('Should not probe Godot when busy');
  };
  assert.throws(
    () => probeRemoteGodot({ host: 'test-gpu', execFileImpl: busyExec }),
    (err) => err.exitCode === 1 && err.code === 'REMOTE_GPU_BUSY',
  );
  assert.throws(
    () => runDoctor({ host: 'test-gpu', execFileImpl: busyExec }),
    (err) => err.exitCode === 1 && err.code === 'REMOTE_GPU_BUSY',
  );

  // 2. --allow-busy proceeds cleanly
  const busyButAllowedExec = (bin, args) => {
    const ps = decodeEncodedCommandFromSshArgs(args);
    if (ps.includes('Get-Process')) return '["Godot_v4.8-stable_win64"]';
    return JSON.stringify({
      tarFound: true,
      godotFound: true,
      godotBin: 'D:\\DevTools\\Godot\\Godot_v4.8_win64_console.exe',
      godotVersion: '4.8.stable.official',
      gpuName: 'NVIDIA GeForce RTX 5060',
      vramTotalMb: 8151,
      vramFreeMb: 7100,
      hasGodotImported: true,
      syncManifest: null,
    });
  };
  const docOk = runDoctor({ host: 'test-gpu', allowBusy: true, execFileImpl: busyButAllowedExec });
  assert.equal(docOk.ok, true);
  assert.equal(docOk.localGuiVerifyPolicy, process.platform === 'darwin' ? 'blocked-by-default-use-host-or-preflight-only' : 'allowed');
  assert.equal(docOk.remoteGodot.gpuBusy.busy, true);
  assert.equal(docOk.remoteGodot.gpuBusy.allowBusy, true);
  assert.equal(docOk.remoteGodot.gpuName, 'NVIDIA GeForce RTX 5060');

  // 3. Missing Godot throws REMOTE_GODOT_NOT_FOUND (exit 2)
  const missingGodotExec = (bin, args) => {
    const ps = decodeEncodedCommandFromSshArgs(args);
    if (ps.includes('Get-Process')) return '[]';
    return JSON.stringify({ tarFound: true, godotFound: false, godotBin: null });
  };
  assert.throws(
    () => probeRemoteGodot({ host: 'test-gpu', execFileImpl: missingGodotExec }),
    (err) => err.exitCode === 2 && err.code === 'REMOTE_GODOT_NOT_FOUND',
  );

  // 4. CLI doctor --host --dry-run exits 0
  const docDry = runCli(['doctor', '--host', 'test-gpu', '--dry-run', '--json']);
  assert.equal(docDry.status, 0, docDry.stdout + docDry.stderr);
  const docDryJson = JSON.parse(docDry.stdout);
  assert.equal(docDryJson.ok, true);
  assert.equal(docDryJson.remoteGodot.dryRun, true);
  assert.ok(docDryJson.remoteGodot.checkedPatterns.includes('Godot*'));
});

test('R4: hostile flags and conflicting --host --preflight-only are rejected with exit 2', () => {
  const root = makeTempDir('pilot2d-r4-hostile-');
  try {
    const proj = path.join(root, 'game');
    scaffoldProject({ targetDir: proj, template: 'godot4-2d' });
    const base = [
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--out', path.join(root, 'out'),
      '--json',
    ];

    const badCases = [
      ['--host', 'evil;calc'],
      ['--host', '-oProxyCommand=id'],
      ['--host', 'test-gpu', '--remote-dir', 'D:\\work;whoami'],
      ['--host', 'test-gpu', '--remote-dir', 'D:\\work\\..\\escape'],
      ['--host', 'test-gpu', '--remote-dir', '/unix/path'],
      ['--host', 'test-gpu', '--remote-godot-bin', 'D:\\Godot\\g.exe" & calc'],
      ['--host', 'test-gpu', '--remote-godot-bin', 'D:\\Godot\\not-an-exe.bat'],
      ['--host', 'test-gpu', '--busy-procs', 'ok,bad;proc'],
      ['--host', 'test-gpu', '--sync-mode', 'mirror'],
      ['--host', 'test-gpu', '--remote-rendering-driver', 'metal-bogus'],
      ['--host', 'test-gpu', '--preflight-only'],
    ];

    for (const extra of badCases) {
      const res = runCli([...base, ...extra]);
      assert.equal(res.status, 2, `Expected exit 2 for ${extra.join(' ')}, got ${res.status}: ${res.stdout}`);
    }

    // PowerShell script builders also reject direct injection calls
    assert.throws(() => buildRemoteProbePowerShell({ remoteGodotDir: 'D:\\bad$(id)' }));
    assert.throws(() => buildRemoteVerifyPowerShell({ remoteDir: 'D:\\bad;dir' }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// R5: Full Mock-SSH Remote E2E & Adversarial Tar Pull Rejection
// ---------------------------------------------------------------------------

test('R5: full mock-SSH verifyGodot4Remote E2E produces valid telemetry, gate-result, contact-sheet, and CSP report.html', async () => {
  const root = makeTempDir('pilot2d-r5-e2e-');
  try {
    const proj = path.join(root, 'game');
    const out = path.join(root, 'out');
    scaffoldProject({ targetDir: proj, template: 'godot4-2d' });

    const replay = JSON.parse(fs.readFileSync(path.join(proj, 'pilot2d/demo-replay.json'), 'utf8'));
    const gate = JSON.parse(fs.readFileSync(path.join(proj, 'pilot2d/demo-gate.json'), 'utf8'));
    const artBible = JSON.parse(fs.readFileSync(path.join(proj, 'pilot2d/demo-art-bible.json'), 'utf8'));
    const sessions = partitionReplaySessions(replay);

    let uploadedTar = null;
    let execCalls = [];
    let pushedRunManifest = null;

    const frameA = makeStylizedFrame(0);
    const frameB = makeStylizedFrame(1);

    const mockExecFile = (bin, args) => {
      assert.equal(bin, 'ssh');
      const ps = decodeEncodedCommandFromSshArgs(args);
      execCalls.push(ps);

      if (ps.includes('Get-Process')) {
        return '[]';
      }
      if (ps.includes('ConvertTo-Json -InputObject $result -Compress -Depth 6')) {
        return JSON.stringify({
          tarFound: true,
          godotFound: true,
          godotBin: 'D:\\DevTools\\Godot\\Godot_v4.8_win64_console.exe',
          godotVersion: '4.8.stable.official',
          gpuName: 'NVIDIA GeForce RTX 5060',
          vramTotalMb: 8151,
          vramFreeMb: 7400,
          hasGodotImported: false,
          syncManifest: null,
        });
      }
      if (ps.includes('run-manifest.json')) {
        // Verify zero untrusted replay/scene strings are interpolated directly into PowerShell
        assert.ok(!ps.includes(replay.name), 'Replay name leaked into PowerShell script');
        assert.ok(!ps.includes('cp1_title'), 'Checkpoint ID leaked into PowerShell script');
        assert.ok(ps.includes('ConvertFrom-Json'));
        assert.ok(ps.includes('finally'));
        assert.ok(ps.includes('Stop-Process'));
        return JSON.stringify({ ok: true, phase: 'done', durationMs: 1234.5, importRan: true });
      }
      throw new Error(`Unexpected mock execFile PowerShell:\n${ps}`);
    };

    const mockSpawn = (bin, args) => {
      assert.equal(bin, 'ssh');
      const ps = decodeEncodedCommandFromSshArgs(args);

      if (ps.includes('-xf -')) {
        return makeMockChildProcess({
          onStdinEnd: (buf) => {
            uploadedTar = buf;
            const parsedUpload = parseTarBuffer(buf);
            const rmEntry = parsedUpload.find((e) => e.name === '.pilot2d-run/run-manifest.json');
            assert.ok(rmEntry, 'Missing .pilot2d-run/run-manifest.json in uploaded tar');
            pushedRunManifest = JSON.parse(rmEntry.data.toString('utf8'));
            assert.ok(parsedUpload.some((e) => e.name === '.pilot2d-run/preflight.gd'));
            assert.ok(parsedUpload.some((e) => e.name === '.pilot2d-run/scripts.txt'));
            assert.ok(parsedUpload.some((e) => e.name === '.pilot2d-run/sync-manifest.next.json'));
          },
          exitCode: 0,
        });
      }

      if (ps.includes('-cf -')) {
        const pullEntries = [];
        const sessionRecords = [];
        let frameCounter = 0;

        sessions.forEach((sess, sIdx) => {
          const cpTelemetry = sess.checkpoints.map((cp) => {
            const imgBuf = (frameCounter % 2 === 0) ? frameA : frameB;
            frameCounter += 1;
            pullEntries.push({ name: `./${cp.capture}`, data: imgBuf });
            return {
              id: cp.id,
              frameFile: cp.capture,
              frameIndex: 12 + frameCounter * 6,
              avgFps: 60.0,
              drawCalls: 42,
              errors: 0,
            };
          });

          const telName = `session-telemetry-${sIdx}.json`;
          pullEntries.push({
            name: `./${telName}`,
            data: Buffer.from(JSON.stringify({
              engineVersion: 'godot-4.8.0.stable',
              renderingDriver: 'vulkan',
              renderingMethod: 'forward_plus',
              startupMs: 620 + sIdx * 15,
              runtimeErrors: 0,
              avgFps: 60.0,
              onePercentLowFps: 58.5,
              maxDrawCalls: 42,
              checkpoints: cpTelemetry,
            }), 'utf8'),
          });

          sessionRecords.push({
            index: sIdx,
            exitCode: 0,
            timedOut: false,
            durationMs: 420,
            stdout: '',
            stderr: '',
            telemetryFile: telName,
          });
        });

        pullEntries.push({
          name: './remote-run-result.json',
          data: Buffer.from(JSON.stringify({
            ok: true,
            phase: 'done',
            importRan: true,
            durationMs: 1234.5,
            sessions: sessionRecords,
          }), 'utf8'),
        });

        return makeMockChildProcess({
          stdoutBuffer: buildTarBuffer(pullEntries),
          exitCode: 0,
        });
      }

      throw new Error(`Unexpected mock spawn PowerShell:\n${ps}`);
    };

    const result = await verifyGodot4Remote({
      host: 'test-gpu',
      projectDir: proj,
      replay,
      gate,
      artBible,
      outDir: out,
      remoteRenderingDriver: 'vulkan',
      syncMode: 'delta',
      execFileImpl: mockExecFile,
      spawnImpl: mockSpawn,
    });

    assert.equal(result.ok, true, JSON.stringify(result.failures));
    assert.equal(result.exitCode, 0);
    assert.equal(result.mode, 'remote-gpu');
    assert.equal(result.remote.hostAlias, 'test-gpu');
    assert.equal(result.remote.gpuName, 'NVIDIA GeForce RTX 5060');
    assert.equal(result.remote.syncMode, 'delta');
    assert.ok(result.remote.filesUploaded > 0);
    assert.ok(uploadedTar && uploadedTar.length > 0);
    assert.ok(pushedRunManifest && pushedRunManifest.needsImport === true);
    assert.equal(execCalls.length, 3); // busy + probe + verify

    // Validate generated telemetry.json
    const telText = fs.readFileSync(path.join(out, 'telemetry.json'), 'utf8');
    assert.ok(!telText.includes(HOST_HOME_PREFIX), 'Host home path leaked into telemetry.json');
    const telObj = JSON.parse(telText);
    assert.equal(validateTelemetry(telObj).ok, true);
    assert.equal(telObj.remote.mode, 'remote-gpu');
    assert.equal(telObj.remote.hostAlias, 'test-gpu');

    // Validate gate-result.json, contact-sheet.png, and CSP report.html
    assert.ok(fs.existsSync(path.join(out, 'gate-result.json')));
    assert.ok(fs.existsSync(path.join(out, 'contact-sheet.png')));
    assert.ok(fs.existsSync(path.join(out, 'contact-sheet.svg')));
    const html = fs.readFileSync(path.join(out, 'report.html'), 'utf8');
    assert.match(html, /Content-Security-Policy/);
    assert.ok(!/<script\b/i.test(html));
    assert.ok(!html.includes(HOST_HOME_PREFIX));

    // Optionally persist sample mock E2E artifacts when caller sets PILOT2D_SAVE_MOCK_ARTIFACTS_DIR
    const saveDir = process.env.PILOT2D_SAVE_MOCK_ARTIFACTS_DIR;
    if (saveDir) {
      fs.mkdirSync(saveDir, { recursive: true });
      for (const file of ['telemetry.json', 'gate-result.json', 'contact-sheet.png', 'report.html']) {
        fs.copyFileSync(path.join(out, file), path.join(saveDir, file));
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R5: adversarial pulled tar entries are rejected fail-closed', () => {
  const root = makeTempDir('pilot2d-r5-advtar-');
  try {
    const out = path.join(root, 'out');
    fs.mkdirSync(out, { recursive: true });

    // 1. Traversal ../escape.png
    const travTar = buildTarBuffer([{ name: '../escape.png', data: Buffer.from('bad') }]);
    assert.throws(
      () => validatePulledArtifactEntries(parseTarBuffer(travTar), out),
      (err) => err.code === 'PATH_TRAVERSAL',
    );

    // 2. Absolute /etc/passwd.txt
    const absTar = buildTarBuffer([{ name: '/etc/passwd.txt', data: Buffer.from('bad') }]);
    assert.throws(
      () => validatePulledArtifactEntries(parseTarBuffer(absTar), out),
      (err) => err.code === 'PATH_TRAVERSAL',
    );

    // 3. Symlink entry
    const symTar = buildTarBuffer([{ name: 'link.png', type: 'symlink', linkname: '/etc/passwd' }]);
    assert.throws(
      () => validatePulledArtifactEntries(parseTarBuffer(symTar), out),
      (err) => err.code === 'SYMLINK_ESCAPE',
    );

    // 4. Hardlink entry
    const hardTar = buildTarBuffer([{ name: 'hard.png', type: 'hardlink', linkname: 'other.png' }]);
    assert.throws(
      () => validatePulledArtifactEntries(parseTarBuffer(hardTar), out),
      (err) => err.code === 'SYMLINK_ESCAPE',
    );

    // 5. Disallowed extension (.exe)
    const exeTar = buildTarBuffer([{ name: 'payload.exe', data: Buffer.from('MZ') }]);
    assert.throws(
      () => validatePulledArtifactEntries(parseTarBuffer(exeTar), out),
      (err) => err.code === 'DISALLOWED_EXTENSION',
    );

    // 6. Oversized file (> 50 MiB)
    assert.throws(
      () => validatePulledArtifactEntries([
        { name: 'huge.png', type: 'file', size: 51 * 1024 * 1024, data: Buffer.alloc(0) },
      ], out),
      (err) => err.code === 'PULL_FILE_TOO_LARGE',
    );

    // 7. Too many files (> 256)
    const many = Array.from({ length: 257 }, (_, i) => ({
      name: `f-${i}.png`,
      type: 'file',
      size: 1,
      data: Buffer.from([1]),
    }));
    assert.throws(
      () => validatePulledArtifactEntries(many, out),
      (err) => err.code === 'PULL_LIMIT_EXCEEDED',
    );

    // 8. Valid entries pass cleanly
    const goodTar = buildTarBuffer([
      { name: './01-title.png', data: Buffer.from([1, 2, 3]) },
      { name: './session-telemetry-0.json', data: Buffer.from('{}') },
      { name: './run.log', data: Buffer.from('ok\n') },
      { name: './notes.txt', data: Buffer.from('ok\n') },
    ]);
    const valid = validatePulledArtifactEntries(parseTarBuffer(goodTar), out);
    assert.equal(valid.length, 4);
    assert.deepEqual(valid.map((v) => v.name), ['01-title.png', 'session-telemetry-0.json', 'run.log', 'notes.txt']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Checker Regression Tests: P0-1, P1-1, P1-2, P1-3, P1-4
// ---------------------------------------------------------------------------

test('P0-1 regression: Unicode curly-quote and dash injection blocked and Base64-encoded in PowerShell', () => {
  const root = makeTempDir('pilot2d-p0-1-');
  try {
    const proj = path.join(root, 'game');
    scaffoldProject({ targetDir: proj, template: 'godot4-2d' });
    const base = [
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--out', path.join(root, 'out'),
      '--host', 'test-gpu',
      '--dry-run',
      '--json',
    ];

    const unicodeChars = ['\u2018', '\u2019', '\u201A', '\u201B', '\u201C', '\u201D', '\u201E', '\u201F', '\u2013', '\u2014', '\u2015'];
    for (const ch of unicodeChars) {
      const rDir = runCli([...base, '--remote-dir', `D:\\work${ch}id`]);
      assert.equal(rDir.status, 2, `Expected exit 2 for --remote-dir with U+${ch.charCodeAt(0).toString(16)}`);
      assert.equal(JSON.parse(rDir.stdout).error.code, 'INVALID_WINDOWS_PATH');

      const rBin = runCli([...base, '--remote-godot-bin', `D:\\Godot\\g${ch}.exe`]);
      assert.equal(rBin.status, 2, `Expected exit 2 for --remote-godot-bin with U+${ch.charCodeAt(0).toString(16)}`);
      assert.equal(JSON.parse(rBin.stdout).error.code, 'INVALID_WINDOWS_PATH');
    }

    // PowerShell builders encode paths via Base64 UTF-8 instead of raw single-quoted literals
    const probePs = buildRemoteProbePowerShell({
      remoteGodotDir: 'D:\\DevTools\\Godot',
      remoteGodotBin: 'D:\\DevTools\\Godot\\godot.exe',
      remoteDir: 'D:\\Pilot2DWork\\my-game',
    });
    assert.ok(probePs.includes('FromBase64String('));
    assert.ok(!probePs.includes("'D:\\Pilot2DWork\\my-game'"));
    assert.ok(!probePs.includes("'D:\\DevTools\\Godot\\godot.exe'"));

    const verifyPs = buildRemoteVerifyPowerShell({ remoteDir: 'D:\\Pilot2DWork\\my-game' });
    assert.ok(verifyPs.includes('FromBase64String('));
    assert.ok(!verifyPs.includes("'D:\\Pilot2DWork\\my-game'"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-1 regression: quoteWinArg and PowerShell Quote-WinArg follow single-pass CommandLineToArgvW rules', () => {
  // Verify exact expected CommandLineToArgvW outputs
  assert.equal(quoteWinArg(''), '""');
  assert.equal(quoteWinArg('a "b"'), '"a \\"b\\""');
  assert.equal(quoteWinArg('a\\"b'), '"a\\\\\\"b"');
  assert.equal(quoteWinArg('a\\\\"b'), '"a\\\\\\\\\\"b"');
  assert.equal(quoteWinArg('D:\\dir with space\\'), '"D:\\dir with space\\\\"');
  assert.equal(quoteWinArg('--scene=a\\"b'), '"--scene=a\\\\\\"b"');

  // Every embedded quote inside outer quotes must be preceded by an ODD number of backslashes
  for (const sample of ['a "b"', 'a\\"b', 'a\\\\"b', '--scene=a\\"b', 'x\\\\\\"y']) {
    const q = quoteWinArg(sample);
    assert.ok(q.startsWith('"') && q.endsWith('"'));
    const inner = q.slice(1, -1);
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === '"') {
        let bs = 0;
        let j = i - 1;
        while (j >= 0 && inner[j] === '\\') { bs += 1; j -= 1; }
        assert.equal(bs % 2, 1, `Expected odd backslashes before quote in ${q}, got ${bs}`);
      }
    }
  }

  // Verify trailing backslashes are doubled
  const dirQuoted = quoteWinArg('D:\\dir with space\\');
  const trailingBs = dirQuoted.slice(1, -1).match(/\\+$/)[0].length;
  assert.equal(trailingBs, 2);

  // Verify generated PowerShell script uses canonical single-pass [regex]::Replace
  const verifyPs = buildRemoteVerifyPowerShell({ remoteDir: 'D:\\Pilot2DWork\\demo' });
  assert.ok(verifyPs.includes('[regex]::Replace($a,'));
  assert.ok(verifyPs.includes('$1$1\\"'));
  assert.ok(verifyPs.includes('[regex]::Replace($s,'));
  assert.ok(verifyPs.includes('(\\\\+)$'));
});

test('P1-2 regression: parsePaxHeaders uses UTF-8 byte lengths and catches traversal after multi-byte comment', () => {
  const makePaxRecord = (str) => {
    // Compute exact POSIX byte length including digits, space, payload, and trailing LF
    const bodyBytes = Buffer.byteLength(str, 'utf8') + 2; // space + \n
    let totalLen = bodyBytes + String(bodyBytes).length;
    while (totalLen !== bodyBytes + String(totalLen).length) {
      totalLen = bodyBytes + String(totalLen).length;
    }
    return Buffer.from(`${totalLen} ${str}\n`, 'utf8');
  };

  const commentRec = makePaxRecord('comment=测试测试测试测试测试');
  const pathRec = makePaxRecord('path=../evil.png');
  const paxPayload = Buffer.concat([commentRec, pathRec]);

  // Direct parsePaxHeaders must recover exact path despite multi-byte UTF-8 comment
  const parsedPax = parsePaxHeaders(paxPayload);
  assert.equal(parsedPax.comment, '测试测试测试测试测试');
  assert.equal(parsedPax.path, '../evil.png');

  // Full tar parse + validation MUST catch and reject the traversal
  const root = makeTempDir('pilot2d-p1-2-');
  try {
    const out = path.join(root, 'out');
    fs.mkdirSync(out, { recursive: true });
    const tar = buildTarBuffer([
      { name: 'PaxHeader/safe.png', type: 'pax', data: paxPayload },
      { name: 'safe.png', data: Buffer.from('payload') },
    ]);
    const entries = parseTarBuffer(tar);
    assert.equal(entries[0].name, '../evil.png');
    assert.throws(
      () => validatePulledArtifactEntries(entries, out),
      (err) => err.code === 'PATH_TRAVERSAL',
    );

    // Malformed PAX records fail closed
    assert.throws(() => parsePaxHeaders(Buffer.from('badrecord\n', 'utf8')), (err) => err.code === 'TAR_INVALID');
    assert.throws(() => parsePaxHeaders(Buffer.from('5 a=b', 'utf8')), (err) => err.code === 'TAR_INVALID');
    assert.throws(() => parsePaxHeaders(Buffer.from('99 a=b\n', 'utf8')), (err) => err.code === 'TAR_INVALID');
    assert.throws(() => parsePaxHeaders(makePaxRecord('__proto__=x')), (err) => err.code === 'TAR_INVALID');

    // Excess metadata header bomb fails closed via MAX_TAR_HEADERS
    assert.ok(MAX_TAR_HEADERS >= 512);
    const bombEntries = [];
    const tinyPax = makePaxRecord('comment=ok');
    for (let i = 0; i < 12; i += 1) {
      bombEntries.push({ name: `PaxHeader/h${i}`, type: 'pax', data: tinyPax });
    }
    const bombTar = buildTarBuffer(bombEntries);
    assert.throws(
      () => parseTarBuffer(bombTar, { maxHeaders: 10 }),
      (err) => err.code === 'PULL_LIMIT_EXCEEDED',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-3 regression: .GODOT/.Git/Node_Modules protected case-insensitively across scan, delta plan, and PowerShell', () => {
  const root = makeTempDir('pilot2d-p1-3-');
  try {
    const proj = path.join(root, 'game');
    scaffoldProject({ targetDir: proj, template: 'godot4-2d' });
    fs.mkdirSync(path.join(proj, '.GODOT/imported'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.GODOT/imported/foo.scn'), 'cache');
    fs.mkdirSync(path.join(proj, '.Git'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.Git/HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(path.join(proj, 'Node_Modules/pkg'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'Node_Modules/pkg/index.js'), 'x');

    const localManifest = scanLocalProjectForSync(proj);
    assert.equal(localManifest.files['.GODOT/imported/foo.scn'], undefined);
    assert.equal(localManifest.files['.Git/HEAD'], undefined);
    assert.equal(localManifest.files['Node_Modules/pkg/index.js'], undefined);

    const tamperedRemote = {
      files: {
        ...localManifest.files,
        '.GODOT/imported/foo.scn': { sha256: '1'.repeat(64), size: 5 },
        '.Git/HEAD': { sha256: '2'.repeat(64), size: 5 },
        '.PILOT2D-RUN/run-manifest.json': { sha256: '3'.repeat(64), size: 5 },
        'Node_Modules/pkg/index.js': { sha256: '4'.repeat(64), size: 5 },
        'scripts/actually_stale.gd': { sha256: '5'.repeat(64), size: 5 },
      },
      assetDigest: localManifest.assetDigest,
      hasGodotImported: true,
    };

    const plan = computeDeltaSyncPlan(localManifest, tamperedRemote, 'delta');
    assert.deepEqual(plan.toDelete, ['scripts/actually_stale.gd']);

    const verifyPs = buildRemoteVerifyPowerShell({ remoteDir: 'D:\\Pilot2DWork\\demo' });
    assert.ok(verifyPs.includes('ToLowerInvariant()'));
    assert.ok(verifyPs.includes('OrdinalIgnoreCase'));
    assert.ok(verifyPs.includes('ReparsePoint'));
    assert.ok(verifyPs.includes('$rootWithSep'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-4 regression: failed preflight keeps import-pending.flag and defers sync-manifest promotion so next run runs --import', async () => {
  const root = makeTempDir('pilot2d-p1-4-');
  try {
    const proj = path.join(root, 'game');
    const out1 = path.join(root, 'out1');
    const out2 = path.join(root, 'out2');
    scaffoldProject({ targetDir: proj, template: 'godot4-2d' });
    const replay = JSON.parse(fs.readFileSync(path.join(proj, 'pilot2d/demo-replay.json'), 'utf8'));
    const gate = JSON.parse(fs.readFileSync(path.join(proj, 'pilot2d/demo-gate.json'), 'utf8'));

    // Verify PowerShell checks class cache, runs --import --quit BEFORE preflight, gates sync-manifest promotion, and removes flag strictly after --import exit 0
    const probePs = buildRemoteProbePowerShell({ remoteDir: 'D:\\Pilot2DWork\\demo' });
    assert.ok(probePs.includes('global_script_class_cache.cfg'));
    assert.ok(probePs.includes('hasClassCache'));
    const verifyPs = buildRemoteVerifyPowerShell({ remoteDir: 'D:\\Pilot2DWork\\demo' });
    assert.ok(verifyPs.includes('import-pending.flag'));
    assert.ok(verifyPs.includes('global_script_class_cache.cfg'));
    assert.ok(verifyPs.includes("'--import', '--quit'"));
    assert.ok(verifyPs.indexOf("'--import', '--quit'") < verifyPs.indexOf('preflight.gd'), '--import must run BEFORE preflight.gd');
    assert.ok(verifyPs.includes('$importOk = $true'));
    assert.ok(verifyPs.includes('if ($importOk -and $runResult.phase -ne "preflight" -and $runResult.phase -ne "import"'));

    // Simulate run 1: asset added, preflight fails -> tar includes import-pending.flag
    let run1HadFlag = false;
    let run1ManifestNeedsImport = false;
    const mockExecRun1 = (bin, args) => {
      const ps = decodeEncodedCommandFromSshArgs(args);
      if (ps.includes('Get-Process')) return '[]';
      if (ps.includes('ConvertTo-Json -InputObject $result -Compress -Depth 6')) {
        return JSON.stringify({
          tarFound: true,
          godotFound: true,
          godotBin: 'D:\\DevTools\\Godot\\godot.exe',
          godotVersion: '4.8.stable',
          hasGodotImported: true,
          importPending: false,
          syncManifest: { files: {}, assetDigest: 'old', version: 1 },
        });
      }
      return JSON.stringify({ ok: false, phase: 'preflight', durationMs: 50, importRan: false });
    };
    const mockSpawnRun1 = (bin, args) => {
      const ps = decodeEncodedCommandFromSshArgs(args);
      if (ps.includes('-xf -')) {
        return makeMockChildProcess({
          onStdinEnd: (buf) => {
            const entries = parseTarBuffer(buf);
            run1HadFlag = entries.some((e) => e.name === '.pilot2d-run/import-pending.flag');
            const rm = JSON.parse(entries.find((e) => e.name === '.pilot2d-run/run-manifest.json').data.toString('utf8'));
            run1ManifestNeedsImport = rm.needsImport;
          },
          exitCode: 0,
        });
      }
      const resTar = buildTarBuffer([{
        name: './remote-run-result.json',
        data: Buffer.from(JSON.stringify({
          ok: false,
          phase: 'preflight',
          importRan: false,
          preflight: { exitCode: 1, timedOut: false, stdout: '', stderr: 'Parse Error: broken' },
          sessions: [],
        }), 'utf8'),
      }]);
      return makeMockChildProcess({ stdoutBuffer: resTar, exitCode: 0 });
    };

    const r1 = await verifyGodot4Remote({
      host: 'test-gpu',
      projectDir: proj,
      replay,
      gate,
      outDir: out1,
      execFileImpl: mockExecRun1,
      spawnImpl: mockSpawnRun1,
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.phase, 'preflight');
    assert.equal(run1ManifestNeedsImport, true);
    assert.equal(run1HadFlag, true);

    // Simulate run 2: remote still has importPending=true (even if local/remote assetDigest matched!)
    const localManifest = scanLocalProjectForSync(proj);
    const planWithPending = computeDeltaSyncPlan(
      localManifest,
      { ...localManifest, hasGodotImported: true, importPending: true },
      'delta',
    );
    assert.equal(planWithPending.needsImport, true);

    let run2ManifestNeedsImport = false;
    const mockExecRun2 = (bin, args) => {
      const ps = decodeEncodedCommandFromSshArgs(args);
      if (ps.includes('Get-Process')) return '[]';
      if (ps.includes('ConvertTo-Json -InputObject $result -Compress -Depth 6')) {
        return JSON.stringify({
          tarFound: true,
          godotFound: true,
          godotBin: 'D:\\DevTools\\Godot\\godot.exe',
          godotVersion: '4.8.stable',
          hasGodotImported: true,
          importPending: true,
          syncManifest: { files: localManifest.files, assetDigest: localManifest.assetDigest, version: 1 },
        });
      }
      return JSON.stringify({ ok: false, phase: 'import', durationMs: 50, importRan: true });
    };
    const mockSpawnRun2 = (bin, args) => {
      const ps = decodeEncodedCommandFromSshArgs(args);
      if (ps.includes('-xf -')) {
        return makeMockChildProcess({
          onStdinEnd: (buf) => {
            const entries = parseTarBuffer(buf);
            const rm = JSON.parse(entries.find((e) => e.name === '.pilot2d-run/run-manifest.json').data.toString('utf8'));
            run2ManifestNeedsImport = rm.needsImport;
          },
          exitCode: 0,
        });
      }
      const resTar = buildTarBuffer([{
        name: './remote-run-result.json',
        data: Buffer.from(JSON.stringify({
          ok: false,
          phase: 'import',
          importRan: true,
          import: { exitCode: 1, timedOut: false, stdout: '', stderr: 'Import failed' },
          sessions: [],
        }), 'utf8'),
      }]);
      return makeMockChildProcess({ stdoutBuffer: resTar, exitCode: 0 });
    };

    const r2 = await verifyGodot4Remote({
      host: 'test-gpu',
      projectDir: proj,
      replay,
      gate,
      outDir: out2,
      execFileImpl: mockExecRun2,
      spawnImpl: mockSpawnRun2,
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.phase, 'import');
    assert.equal(run2ManifestNeedsImport, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-5 regression: SAFE_WIN_PATH_RE is strictly linear O(n) with no ReDoS backtracking', () => {
  const payload = 'D:\\' + 'a'.repeat(240) + '!';
  const t0 = performance.now();
  assert.throws(
    () => validateRemoteWindowsDir(payload),
    (err) => err.exitCode === 2 && err.code === 'INVALID_WINDOWS_PATH',
  );
  assert.throws(
    () => validateRemoteGodotBin(payload),
    (err) => err.exitCode === 2 && err.code === 'INVALID_WINDOWS_PATH',
  );
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `Expected < 50ms linear validation, took ${elapsedMs.toFixed(2)}ms`);

  // Also reject consecutive backslashes (incl. right after drive root) and whitespace-only segments cleanly
  assert.throws(
    () => validateRemoteWindowsDir('D:\\\\sub'),
    (err) => err.exitCode === 2 && err.code === 'INVALID_WINDOWS_PATH',
  );
  assert.throws(
    () => validateRemoteWindowsDir('D:\\work\\\\sub'),
    (err) => err.exitCode === 2 && err.code === 'INVALID_WINDOWS_PATH',
  );
  assert.throws(
    () => validateRemoteWindowsDir('D:\\work\\   \\sub'),
    (err) => err.exitCode === 2 && err.code === 'INVALID_WINDOWS_PATH',
  );
  // Valid paths still pass
  assert.equal(validateRemoteWindowsDir('D:\\Pilot2DWork\\my-game'), 'D:\\Pilot2DWork\\my-game');
  assert.equal(validateRemoteGodotBin('D:\\DevTools\\Godot\\Godot_v4.8_win64_console.exe'), 'D:\\DevTools\\Godot\\Godot_v4.8_win64_console.exe');
});
