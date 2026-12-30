import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createImage, decodePng, encodePng, fillRect } from '../src/imaging/png.mjs';
import {
  AUDIO_SFX_REPORT_FILE,
  EARSHOT_INSTALL_CMD,
  EARSHOT_VENV_DISPLAY_LOCATION,
  runAudioSfx,
} from '../src/asset/audio-sfx.mjs';
import { validateAudioSfxReport } from '../src/schema/audio-sfx.mjs';
import { computeLoopCheckMetrics, decodeWavBuffer } from '../src/audio/verify.mjs';
import { validateAudioVerifyReport } from '../src/schema/audio-verify.mjs';
import { PARTS_RIG_PREVIEW_FILE } from '../src/asset/sheet-ingest.mjs';
import { validateSheetIngestReport } from '../src/schema/sheet-ingest.mjs';

const BIN = path.resolve('bin/pilot2d.mjs');
const HAS_FFMPEG = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, envOverrides = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...envOverrides },
  });
}

function encodePcm16Wav(samples, sampleRate = 48000, channels = 1) {
  const frameCount = Math.floor(samples.length / channels);
  const dataSize = frameCount * channels * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < frameCount * channels; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

function writeMockEarshot(dir, { clipped = false } = {}) {
  const scriptPath = path.join(dir, 'mock-earshot.mjs');
  const source = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const outIdx = args.indexOf('-o');
if (args[0] !== 'make' || outIdx < 0 || !args[outIdx + 1]) {
  process.stderr.write('unexpected mock args\\n');
  process.exit(2);
}
const countIdx = args.indexOf('--count');
const count = countIdx >= 0 ? Number.parseInt(args[countIdx + 1], 10) : 1;
const outFile = args[outIdx + 1];
const sr = 48000;
const n = Math.floor(sr * 0.6);
const clippedMode = ${clipped ? 'true' : 'false'};

function makeWav() {
  const dataSize = n * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const env = clippedMode ? 1.0 : Math.exp(-3.5 * t) * Math.min(1, t / 0.008);
    let s = clippedMode
      ? Math.max(-1, Math.min(1, 2.4 * Math.sin(2 * Math.PI * 440 * t)))
      : 0.55 * env * Math.sin(2 * Math.PI * 440 * t);
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * 32767), 44 + i * 2);
  }
  return buf;
}

const wav = makeWav();
fs.mkdirSync(path.dirname(outFile), { recursive: true });
if (count <= 1) {
  fs.writeFileSync(outFile, wav);
} else {
  const ext = path.extname(outFile);
  const stem = path.basename(outFile, ext);
  const baseDir = path.dirname(outFile);
  for (let k = 1; k <= count; k++) {
    fs.writeFileSync(path.join(baseDir, stem + '_' + k + ext), wav);
  }
}
`;
  fs.writeFileSync(scriptPath, source, { mode: 0o755 });
  return scriptPath;
}

// =========================================================================
// Q1 — pilot2d audio sfx thin adapter + doctor probe
// =========================================================================

test('Q1a: audio sfx dry-run spawns 0 subprocesses and returns schema-valid plan', () => {
  const tmp = makeTempDir('pilot2d-p7b-q1dry-');
  try {
    let spawnCount = 0;
    const res = runAudioSfx({
      prompt: 'crisp wooden crate thud',
      outPath: path.join(tmp, 'crate_hit.wav'),
      count: 2,
      dryRun: true,
      spawnImpl: () => {
        spawnCount += 1;
        throw new Error('dry-run must never spawn subprocesses');
      },
    });
    assert.equal(spawnCount, 0);
    assert.equal(res.exitCode, 0);
    assert.equal(res.report.dryRun, true);
    assert.deepEqual(res.report.outputFiles, ['crate_hit_1.wav', 'crate_hit_2.wav']);
    assert.equal(res.report.prepEnabled, true);
    assert.equal(res.report.verifyEnabled, true);
    assert.ok(Array.isArray(res.report.earshotArgs));
    assert.equal(validateAudioSfxReport(res.report).ok, true);
    assert.doesNotMatch(JSON.stringify(res.report), /\/Users\//);

    const cliRes = runCli([
      'audio', 'sfx',
      '--prompt', 'metallic coin chime',
      '--out', path.join(tmp, 'coin.wav'),
      '--dry-run',
      '--json',
    ], { PILOT2D_EARSHOT_BIN: '/nonexistent/earshot' });
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const cliReport = JSON.parse(cliRes.stdout);
    assert.equal(cliReport.dryRun, true);
    assert.deepEqual(cliReport.outputFiles, ['coin.wav']);
    assert.doesNotMatch(cliRes.stdout, /\/Users\//);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Q1b: audio sfx missing binary exits 2 with EARSHOT_NOT_INSTALLED and uv command; symlink/traversal/prompt guards exit 2', () => {
  const tmp = makeTempDir('pilot2d-p7b-q1guard-');
  try {
    const missRes = runCli([
      'audio', 'sfx',
      '--prompt', 'jump whoosh',
      '--out', path.join(tmp, 'jump.wav'),
      '--json',
    ], { PILOT2D_EARSHOT_BIN: '/nonexistent-earshot-bin' });
    assert.equal(missRes.status, 2);
    const missPayload = JSON.parse(missRes.stdout || missRes.stderr);
    assert.equal(missPayload.error.code, 'EARSHOT_NOT_INSTALLED');
    assert.ok(missPayload.error.message.includes('uv venv ~/.cache/pilot2d/earshot-venv'));
    assert.ok(EARSHOT_INSTALL_CMD.includes('Leonxlnx/earshot'));

    // Symlink --out leaf
    const realFile = path.join(tmp, 'real.wav');
    fs.writeFileSync(realFile, Buffer.alloc(16));
    const linkOut = path.join(tmp, 'link.wav');
    fs.symlinkSync(realFile, linkOut);
    const symRes = runCli([
      'audio', 'sfx',
      '--prompt', 'click',
      '--out', linkOut,
      '--dry-run',
      '--json',
    ]);
    assert.equal(symRes.status, 2);
    assert.equal(JSON.parse(symRes.stdout || symRes.stderr).error.code, 'SYMLINK_ESCAPE');

    // Symlink parent directory --out
    const realDir = path.join(tmp, 'real-dir');
    fs.mkdirSync(realDir);
    const linkDir = path.join(tmp, 'link-dir');
    fs.symlinkSync(realDir, linkDir);
    const symDirRes = runCli([
      'audio', 'sfx',
      '--prompt', 'click',
      '--out', path.join(linkDir, 'out.wav'),
      '--dry-run',
      '--json',
    ]);
    assert.equal(symDirRes.status, 2);
    assert.equal(JSON.parse(symDirRes.stdout || symDirRes.stderr).error.code, 'SYMLINK_ESCAPE');

    // Traversal --out
    const travRes = runCli([
      'audio', 'sfx',
      '--prompt', 'click',
      '--out', '../escape.wav',
      '--dry-run',
      '--json',
    ]);
    assert.equal(travRes.status, 2);
    assert.equal(JSON.parse(travRes.stdout || travRes.stderr).error.code, 'SYMLINK_ESCAPE');

    // Invalid prompts
    const emptyRes = runCli(['audio', 'sfx', '--prompt', '   ', '--out', path.join(tmp, 'a.wav'), '--dry-run']);
    assert.equal(emptyRes.status, 2);
    const longRes = runCli(['audio', 'sfx', '--prompt', 'x'.repeat(501), '--out', path.join(tmp, 'a.wav'), '--dry-run']);
    assert.equal(longRes.status, 2);
    const ctrlRes = runCli(['audio', 'sfx', '--prompt', 'bad\x07bell', '--out', path.join(tmp, 'a.wav'), '--dry-run']);
    assert.equal(ctrlRes.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Q1c: mock PILOT2D_EARSHOT_BIN chains audio prep + verify (PASS) and clipped WAV fails exit 1', { skip: !HAS_FFMPEG }, () => {
  const tmp = makeTempDir('pilot2d-p7b-q1exec-');
  try {
    const okMock = writeMockEarshot(tmp, { clipped: false });
    const outDir = path.join(tmp, 'ok-out');
    const outWav = path.join(outDir, 'spark.wav');

    const okRes = runCli([
      'audio', 'sfx',
      '--prompt', 'bright magic spark',
      '--out', outWav,
      '--json',
    ], { PILOT2D_EARSHOT_BIN: okMock });
    assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);
    const okReport = JSON.parse(okRes.stdout);
    assert.equal(okReport.ok, true);
    assert.deepEqual(okReport.outputFiles, ['spark.wav']);
    assert.deepEqual(okReport.preparedFiles, ['spark.wav']);
    assert.equal(okReport.verifiedFiles[0].ok, true);
    assert.doesNotMatch(okRes.stdout, /\/Users\//);

    const reportPath = path.join(outDir, AUDIO_SFX_REPORT_FILE);
    assert.ok(fs.existsSync(reportPath));
    const reportRaw = fs.readFileSync(reportPath, 'utf8');
    assert.doesNotMatch(reportRaw, /\/Users\//);

    const valRes = runCli(['validate', 'audio-sfx-report', reportPath, '--json']);
    assert.equal(valRes.status, 0, valRes.stdout + valRes.stderr);

    // Reject host path leak in validate
    const leaked = JSON.parse(reportRaw);
    leaked.outputFiles = [`/${'Us'}${'ers'}/example/leak.wav`];
    assert.equal(validateAudioSfxReport(leaked).ok, false);

    // Count=2 multi-output run
    const multiOut = path.join(tmp, 'multi-out', 'step.wav');
    const multiRes = runCli([
      'audio', 'sfx',
      '--prompt', 'soft grass footstep',
      '--out', multiOut,
      '--count', '2',
      '--json',
    ], { PILOT2D_EARSHOT_BIN: okMock });
    assert.equal(multiRes.status, 0, multiRes.stdout + multiRes.stderr);
    const multiReport = JSON.parse(multiRes.stdout);
    assert.deepEqual(multiReport.outputFiles, ['step_1.wav', 'step_2.wav']);
    assert.equal(multiReport.summary.verifiedPassed, 2);

    // Clipped WAV with --no-prep fails exit 1 via audio verify
    const badDir = path.join(tmp, 'bad-mock');
    fs.mkdirSync(badDir, { recursive: true });
    const clipMock = writeMockEarshot(badDir, { clipped: true });
    const clipOut = path.join(tmp, 'clip-out', 'boom.wav');
    const clipRes = runCli([
      'audio', 'sfx',
      '--prompt', 'distorted boom',
      '--out', clipOut,
      '--no-prep',
      '--json',
    ], { PILOT2D_EARSHOT_BIN: clipMock });
    assert.equal(clipRes.status, 1, clipRes.stdout + clipRes.stderr);
    const clipReport = JSON.parse(clipRes.stdout);
    assert.equal(clipReport.ok, false);
    assert.ok(clipReport.findings.some((f) => f.code === 'AUDIO_CLIPPING' || f.code === 'AUDIO_TRUE_PEAK_EXCEEDED'));
    assert.equal(validateAudioSfxReport(clipReport).ok, true);

    // P1-1: Clipped WAV with DEFAULT --prep ON must NOT be masked by audio prep
    const clipPrepOut = path.join(tmp, 'clip-prep-out', 'boom_raw.wav');
    const clipPrepRes = runCli([
      'audio', 'sfx',
      '--prompt', 'distorted raw boom',
      '--out', clipPrepOut,
      '--json',
    ], { PILOT2D_EARSHOT_BIN: clipMock });
    assert.equal(clipPrepRes.status, 1, clipPrepRes.stdout + clipPrepRes.stderr);
    const clipPrepReport = JSON.parse(clipPrepRes.stdout);
    assert.equal(clipPrepReport.ok, false);
    assert.equal(clipPrepReport.prepEnabled, true);
    assert.deepEqual(clipPrepReport.preparedFiles, []);
    assert.ok(clipPrepReport.findings.some((f) => f.code === 'AUDIO_CLIPPING'));
    assert.equal(validateAudioSfxReport(clipPrepReport).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-2/P1-3/P1-4/P2-3: option-injection, grandparent symlink, validate symlink, and stderr scrubbing', () => {
  const tmp = makeTempDir('pilot2d-p7b-rw1-');
  try {
    // P1-2: leading-dash prompts rejected as INVALID_PROMPT
    for (const badPrompt of ['--help', '-o /tmp/evil', '   --version']) {
      const dashRes = runCli([
        'audio', 'sfx',
        `--prompt=${badPrompt}`,
        '--out', path.join(tmp, 'dash.wav'),
        '--dry-run',
        '--json',
      ]);
      assert.equal(dashRes.status, 2, `expected exit 2 for prompt ${badPrompt}`);
      assert.equal(JSON.parse(dashRes.stdout || dashRes.stderr).error.code, 'INVALID_PROMPT');
    }

    // P1-3: grandparent symlink directory rejected BEFORE mkdirSync/write
    const realRoot = path.join(tmp, 'real-root');
    fs.mkdirSync(realRoot);
    const symGrand = path.join(tmp, 'sym-grand');
    fs.symlinkSync(realRoot, symGrand);
    const deepOut = path.join(symGrand, 'nested', 'sub', 'out.wav');
    const grandRes = runCli([
      'audio', 'sfx',
      '--prompt', 'bell chime',
      '--out', deepOut,
      '--json',
    ], { PILOT2D_EARSHOT_BIN: writeMockEarshot(tmp, { clipped: false }) });
    assert.equal(grandRes.status, 2, grandRes.stdout + grandRes.stderr);
    assert.equal(JSON.parse(grandRes.stdout || grandRes.stderr).error.code, 'SYMLINK_ESCAPE');
    assert.equal(fs.existsSync(path.join(realRoot, 'nested')), false, 'must not create dirs through symlink');

    // P1-4: validate audio-sfx-report rejects symlink leaf and symlink ancestor
    const reportObj = {
      $schema: 'pilot2d://schemas/audio-sfx-report/v1',
      schemaVersion: 1,
      createdAt: '2026-12-30T00:00:00.000Z',
      ok: true,
      dryRun: true,
      prompt: 'bell',
      count: 1,
      earshot: { installed: false, binary: null, source: 'none', location: EARSHOT_VENV_DISPLAY_LOCATION },
      earshotArgs: ['make', 'bell', '-o', 'bell.wav'],
      prepEnabled: true,
      verifyEnabled: true,
      outputFiles: ['bell.wav'],
      preparedFiles: [],
      verifiedFiles: [],
      findings: [],
      summary: { generatedCount: 0, preparedCount: 0, verifiedPassed: 0, verifiedFailed: 0, errorCount: 0 },
      reportFile: AUDIO_SFX_REPORT_FILE,
    };
    const realReport = path.join(realRoot, AUDIO_SFX_REPORT_FILE);
    fs.writeFileSync(realReport, JSON.stringify(reportObj, null, 2) + '\n', 'utf8');
    const symReport = path.join(tmp, 'sym-report.json');
    fs.symlinkSync(realReport, symReport);
    const valSymLeaf = runCli(['validate', 'audio-sfx-report', symReport, '--json']);
    assert.equal(valSymLeaf.status, 2, valSymLeaf.stdout + valSymLeaf.stderr);
    assert.equal(JSON.parse(valSymLeaf.stdout || valSymLeaf.stderr).error.code, 'SYMLINK_ESCAPE');

    const valSymParent = runCli(['validate', 'audio-sfx-report', path.join(symGrand, AUDIO_SFX_REPORT_FILE), '--json']);
    assert.equal(valSymParent.status, 2, valSymParent.stdout + valSymParent.stderr);
    assert.equal(JSON.parse(valSymParent.stdout || valSymParent.stderr).error.code, 'SYMLINK_ESCAPE');

    // P2-3: validate usage text lists audio-sfx-report
    const usageRes = runCli(['validate']);
    assert.equal(usageRes.status, 2);
    assert.match(usageRes.stdout + usageRes.stderr, /audio-sfx-report/);

    // P2-3: earshot stderr host paths (macOS/Linux/Windows) scrubbed cleanly
    const macLeak = `/${'Us'}${'ers'}/alice/secret/earshot.py`;
    const linLeak = `/${'ho'}${'me'}/bob/models/sfx.bin`;
    const winLeak = `C:\\${'Us'}${'ers'}\\alice\\earshot\\run.py`;
    const errMock = path.join(tmp, 'err-earshot.mjs');
    fs.writeFileSync(
      errMock,
      `#!/usr/bin/env node\nprocess.stderr.write(${JSON.stringify(`boom ${macLeak} ${linLeak} ${winLeak}\\n`)});\nprocess.exit(2);\n`,
      { mode: 0o755 },
    );
    const errRes = runCli([
      'audio', 'sfx',
      '--prompt', 'thunder clap',
      '--out', path.join(tmp, 'err-out', 'thunder.wav'),
      '--json',
    ], { PILOT2D_EARSHOT_BIN: errMock });
    assert.equal(errRes.status, 2);
    const errJson = JSON.parse(errRes.stdout || errRes.stderr);
    assert.equal(errJson.error.code, 'EARSHOT_FAILED');
    assert.ok(!errJson.error.message.includes(`/${'Us'}${'ers'}/`));
    assert.ok(!errJson.error.message.includes(`/${'ho'}${'me'}/`));
    assert.ok(!errJson.error.message.includes('C:\\'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P2-1/P2-2: malformed WAV blockAlign/bitsPerSample and float32 NaN/Infinity fail cleanly', { skip: !HAS_FFMPEG }, () => {
  const tmp = makeTempDir('pilot2d-p7b-rw2-');
  try {
    // P2-1a: strict blockAlign equality for 1ch 16-bit PCM (0, 1, 3, 4 all fail exit 2 INVALID_WAV)
    for (const badVal of [0, 1, 3, 4]) {
      const badAlign = encodePcm16Wav(new Float64Array(128), 48000, 1);
      badAlign.writeUInt16LE(badVal, 32); // 1ch PCM16 requires exact blockAlign === 2
      assert.throws(
        () => decodeWavBuffer(badAlign),
        (err) => err && err.code === 'INVALID_WAV' && err.exitCode === 2,
        `expected INVALID_WAV for 1ch PCM16 blockAlign=${badVal}`,
      );
    }
    const badAlignFile = encodePcm16Wav(new Float64Array(128), 48000, 1);
    badAlignFile.writeUInt16LE(4, 32);
    const badAlignPath = path.join(tmp, 'bad_align.wav');
    fs.writeFileSync(badAlignPath, badAlignFile);
    const badAlignRes = runCli(['audio', 'verify', '--input', badAlignPath, '--json']);
    assert.equal(badAlignRes.status, 2);
    assert.equal(JSON.parse(badAlignRes.stdout || badAlignRes.stderr).error.code, 'INVALID_WAV');

    // P2-1b: strict blockAlign equality for 1ch 32-bit float (0, 1, 3, 5, 8 all fail exit 2 INVALID_WAV)
    const makeFloat32Wav = (sampleCount, sampleRate, blockAlignOverride = 4, sampleFn = (i) => 0.35 * Math.sin((2 * Math.PI * 440 * i) / sampleRate)) => {
      const dataSize = sampleCount * 4;
      const fbuf = Buffer.alloc(44 + dataSize);
      fbuf.write('RIFF', 0, 'ascii');
      fbuf.writeUInt32LE(36 + dataSize, 4);
      fbuf.write('WAVE', 8, 'ascii');
      fbuf.write('fmt ', 12, 'ascii');
      fbuf.writeUInt32LE(16, 16);
      fbuf.writeUInt16LE(3, 20); // IEEE float
      fbuf.writeUInt16LE(1, 22);
      fbuf.writeUInt32LE(sampleRate, 24);
      fbuf.writeUInt32LE(sampleRate * 4, 28);
      fbuf.writeUInt16LE(blockAlignOverride, 32);
      fbuf.writeUInt16LE(32, 34);
      fbuf.write('data', 36, 'ascii');
      fbuf.writeUInt32LE(dataSize, 40);
      for (let i = 0; i < sampleCount; i += 1) {
        fbuf.writeFloatLE(sampleFn(i), 44 + i * 4);
      }
      return fbuf;
    };
    for (const badVal of [0, 1, 3, 5, 8]) {
      assert.throws(
        () => decodeWavBuffer(makeFloat32Wav(128, 48000, badVal)),
        (err) => err && err.code === 'INVALID_WAV' && err.exitCode === 2,
        `expected INVALID_WAV for 1ch float32 blockAlign=${badVal}`,
      );
    }

    // P2-1c: valid 16-bit PCM, 24-bit PCM, and 32-bit float WAVs decode cleanly
    assert.equal(decodeWavBuffer(encodePcm16Wav(new Float64Array(128), 48000, 1)).bitDepth, 16);
    const pcm24DataSize = 128 * 3;
    const pcm24 = Buffer.alloc(44 + pcm24DataSize);
    pcm24.write('RIFF', 0, 'ascii');
    pcm24.writeUInt32LE(36 + pcm24DataSize, 4);
    pcm24.write('WAVE', 8, 'ascii');
    pcm24.write('fmt ', 12, 'ascii');
    pcm24.writeUInt32LE(16, 16);
    pcm24.writeUInt16LE(1, 20);
    pcm24.writeUInt16LE(1, 22);
    pcm24.writeUInt32LE(48000, 24);
    pcm24.writeUInt32LE(48000 * 3, 28);
    pcm24.writeUInt16LE(3, 32);
    pcm24.writeUInt16LE(24, 34);
    pcm24.write('data', 36, 'ascii');
    pcm24.writeUInt32LE(pcm24DataSize, 40);
    assert.equal(decodeWavBuffer(pcm24).bitDepth, 24);
    assert.equal(decodeWavBuffer(makeFloat32Wav(128, 48000, 4)).bitDepth, 32);

    // P2-1d: bitsPerSample not a multiple of 8
    const badBits = encodePcm16Wav(new Float64Array(128), 48000, 1);
    badBits.writeUInt16LE(12, 34);
    assert.throws(
      () => decodeWavBuffer(badBits),
      (err) => err && err.code === 'INVALID_WAV' && err.exitCode === 2,
    );

    // P2-2: IEEE float32 WAV with NaN and Infinity fails exit 1 with AUDIO_NON_FINITE_SAMPLES
    const sr = 48000;
    const n = 24000;
    const fbuf = makeFloat32Wav(n, sr, 4, (i) =>
      i === 100 ? Number.NaN : i === 200 ? Number.POSITIVE_INFINITY : 0.35 * Math.sin((2 * Math.PI * 440 * i) / sr),
    );
    const decodedFloat = decodeWavBuffer(fbuf);
    assert.equal(decodedFloat.nonFiniteSampleCount, 2);

    const floatPath = path.join(tmp, 'nonfinite.wav');
    fs.writeFileSync(floatPath, fbuf);
    const floatRes = runCli(['audio', 'verify', '--input', floatPath, '--json']);
    assert.equal(floatRes.status, 1, floatRes.stdout + floatRes.stderr);
    const floatReport = JSON.parse(floatRes.stdout);
    assert.equal(floatReport.ok, false);
    assert.ok(floatReport.findings.some((f) => f.code === 'AUDIO_NON_FINITE_SAMPLES'));
    assert.equal(validateAudioVerifyReport(floatReport).ok, true);

    // P2-2b: float32 WAV with NaN RIGHT AT the loop seam (sample 0 & N-1) must NOT report loopClickDb=-120 / passed=true
    const seamNanBuf = makeFloat32Wav(n, sr, 4, (i) =>
      i === 0 || i === n - 1 ? Number.NaN : 0.45 * Math.cos((2 * Math.PI * 200 * i) / n),
    );
    const seamNanPath = path.join(tmp, 'seam_nan.wav');
    fs.writeFileSync(seamNanPath, seamNanBuf);
    const seamNanDirect = computeLoopCheckMetrics(decodeWavBuffer(seamNanBuf).channelData, sr, -50);
    assert.equal(seamNanDirect.passed, false);
    assert.equal(seamNanDirect.loopClickDb, 0);

    const seamNanRes = runCli(['audio', 'verify', '--input', seamNanPath, '--loop-check', '--json']);
    assert.equal(seamNanRes.status, 1, seamNanRes.stdout + seamNanRes.stderr);
    const seamNanReport = JSON.parse(seamNanRes.stdout);
    assert.equal(seamNanReport.ok, false);
    assert.equal(seamNanReport.loopCheck.passed, false);
    assert.equal(seamNanReport.loopCheck.loopClickDb, 0);
    assert.ok(seamNanReport.findings.some((f) => f.code === 'AUDIO_NON_FINITE_SAMPLES'));
    assert.equal(validateAudioVerifyReport(seamNanReport).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Q1d: pilot2d doctor reports tools.earshot without host path leaks', () => {
  const docRes = runCli(['doctor', '--json'], { PILOT2D_EARSHOT_BIN: '/nonexistent/earshot' });
  assert.equal(docRes.status, 0, docRes.stderr);
  const doc = JSON.parse(docRes.stdout);
  assert.equal(doc.tools.earshot.installed, false);
  assert.equal(doc.tools.earshot.binary, null);
  assert.equal(doc.tools.earshot.location, EARSHOT_VENV_DISPLAY_LOCATION);
  assert.doesNotMatch(JSON.stringify(doc.tools.earshot), /\/Users\//);
});

// =========================================================================
// Q2 — pilot2d audio verify --loop-check
// =========================================================================

test('Q2a: seamless phase-aligned WAV passes --loop-check; hard-truncated & slope-kinked loops fail', { skip: !HAS_FFMPEG }, () => {
  const tmp = makeTempDir('pilot2d-p7b-q2-');
  try {
    const sr = 48000;
    // Exact integer number of cycles (200 cycles of 400 Hz = 24000 samples = 0.5s)
    // Cosine has zero slope at both boundaries; sine also matches slope closely.
    const nSeamless = 24000;
    const seamless = new Float64Array(nSeamless);
    for (let i = 0; i < nSeamless; i += 1) {
      seamless[i] = 0.45 * Math.cos((2 * Math.PI * 200 * i) / nSeamless);
    }
    const seamlessPath = path.join(tmp, 'seamless_loop.wav');
    fs.writeFileSync(seamlessPath, encodePcm16Wav(seamless, sr));

    // Check pure-Node math directly
    const decodedSeamless = decodeWavBuffer(fs.readFileSync(seamlessPath));
    const directMetrics = computeLoopCheckMetrics(decodedSeamless.channelData, sr, -50);
    assert.ok(directMetrics.loopClickDb <= -55, `expected <= -55 dBFS, got ${directMetrics.loopClickDb}`);
    assert.equal(directMetrics.passed, true);

    const passRes = runCli([
      'audio', 'verify',
      '--input', seamlessPath,
      '--loop-check',
      '--json',
    ]);
    assert.equal(passRes.status, 0, passRes.stdout + passRes.stderr);
    const passReport = JSON.parse(passRes.stdout);
    assert.equal(passReport.ok, true);
    assert.ok(passReport.loopCheck.loopClickDb <= -55, `got ${passReport.loopCheck.loopClickDb}`);
    assert.equal(passReport.loopCheck.passed, true);
    assert.equal(passReport.files[0].loopCheck.sampleCount, nSeamless);
    assert.equal(validateAudioVerifyReport(passReport).ok, true);

    // Backwards-compatible call without --loop-check omits loopCheck
    const compatRes = runCli(['audio', 'verify', '--input', seamlessPath, '--json']);
    assert.equal(compatRes.status, 0, compatRes.stderr);
    const compatReport = JSON.parse(compatRes.stdout);
    assert.equal(compatReport.loopCheck, undefined);
    assert.equal(compatReport.files[0].loopCheck, undefined);
    assert.equal(validateAudioVerifyReport(compatReport).ok, true);

    // Hard-truncated non-integer-cycle loop (200.25 cycles -> big wrap jump!)
    const hardTrunc = new Float64Array(nSeamless);
    for (let i = 0; i < nSeamless; i += 1) {
      hardTrunc[i] = 0.45 * Math.sin((2 * Math.PI * 200.25 * i) / nSeamless);
    }
    const hardPath = path.join(tmp, 'hard_trunc_loop.wav');
    fs.writeFileSync(hardPath, encodePcm16Wav(hardTrunc, sr));
    const hardRes = runCli([
      'audio', 'verify',
      '--input', hardPath,
      '--loop-check',
      '--json',
    ]);
    assert.equal(hardRes.status, 1, hardRes.stdout + hardRes.stderr);
    const hardReport = JSON.parse(hardRes.stdout);
    assert.equal(hardReport.ok, false);
    assert.ok(hardReport.findings.some((f) => f.code === 'AUDIO_LOOP_SEAM_CLICK'));
    assert.equal(hardReport.loopCheck.passed, false);
    assert.equal(validateAudioVerifyReport(hardReport).ok, true);

    // Slope-kinked zero-crossing loop: x[0] = 0 and x[N-1] = 0 (jump0 = 0),
    // but forward derivative flips sign sharply at boundary!
    const kink = new Float64Array(nSeamless);
    const step = 0.25;
    for (let i = 0; i < nSeamless; i += 1) {
      kink[i] = 0.45 * Math.sin((2 * Math.PI * 200 * i) / nSeamless);
    }
    kink[0] = 0;
    kink[1] = step;
    kink[nSeamless - 1] = 0;
    kink[nSeamless - 2] = step;
    const kinkPath = path.join(tmp, 'slope_kink_loop.wav');
    fs.writeFileSync(kinkPath, encodePcm16Wav(kink, sr));
    const kinkRes = runCli([
      'audio', 'verify',
      '--input', kinkPath,
      '--loop-check',
      '--json',
    ]);
    assert.equal(kinkRes.status, 1, kinkRes.stdout + kinkRes.stderr);
    const kinkReport = JSON.parse(kinkRes.stdout);
    assert.ok(kinkReport.findings.some((f) => f.code === 'AUDIO_LOOP_SEAM_CLICK'));
    assert.equal(validateAudioVerifyReport(kinkReport).ok, true);

    // Too-short WAV (< 64 samples) rejected by loop check
    const tiny = new Float64Array(32);
    const tinyPath = path.join(tmp, 'tiny.wav');
    fs.writeFileSync(tinyPath, encodePcm16Wav(tiny, sr));
    const tinyRes = runCli(['audio', 'verify', '--input', tinyPath, '--loop-check', '--json']);
    assert.equal(tinyRes.status, 1);
    const tinyReport = JSON.parse(tinyRes.stdout);
    assert.ok(tinyReport.findings.some((f) => f.code === 'AUDIO_LOOP_TOO_SHORT'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Q2b: audio verify --loop-check decodes OGG via ffmpeg', { skip: !HAS_FFMPEG }, () => {
  const tmp = makeTempDir('pilot2d-p7b-q2ogg-');
  try {
    const sr = 48000;
    const n = 24000;
    const hardTrunc = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      hardTrunc[i] = 0.45 * Math.sin((2 * Math.PI * 200.25 * i) / n);
    }
    const wavPath = path.join(tmp, 'trunc.wav');
    const oggPath = path.join(tmp, 'trunc.ogg');
    fs.writeFileSync(wavPath, encodePcm16Wav(hardTrunc, sr));
    // Try libvorbis first, fallback to libopus or native vorbis so OGG decode runs everywhere
    const encoderArgs = [
      ['-c:a', 'libvorbis', '-q:a', '6'],
      ['-c:a', 'libopus', '-b:a', '128k'],
      ['-c:a', 'vorbis', '-strict', '-2', '-b:a', '128k'],
    ];
    let encoded = false;
    for (const args of encoderArgs) {
      const enc = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', wavPath, ...args, oggPath]);
      if (enc.status === 0 && fs.existsSync(oggPath) && fs.statSync(oggPath).size > 0) {
        encoded = true;
        break;
      }
    }
    assert.equal(encoded, true, 'expected ffmpeg to encode OGG via libvorbis, libopus, or vorbis');
    const res = runCli(['audio', 'verify', '--input', oggPath, '--loop-check', '--json']);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.loopCheck.enabled, true);
    assert.ok(report.findings.some((f) => f.code === 'AUDIO_LOOP_SEAM_CLICK'));
    assert.equal(validateAudioVerifyReport(report).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =========================================================================
// Q3 — anim sheet-ingest --mode parts parts-rig-preview.png
// =========================================================================

test('Q3a: --mode parts with 8 anatomy parts emits valid parts-rig-preview.png and jointPreview', () => {
  const tmp = makeTempDir('pilot2d-p7b-q3-');
  try {
    const bg = [143, 166, 154, 255];
    const cellW = 128;
    const cellH = 128;
    const sheet = createImage(4 * cellW, 2 * cellH, bg);
    const put = (col, row, x, y, w, h, color) => fillRect(sheet, col * cellW + x, row * cellH + y, w, h, color);

    // Row 0: torso, head, leg_fl, leg_fr
    put(0, 0, 22, 34, 84, 56, [196, 86, 68, 255]); // torso
    put(1, 0, 38, 36, 52, 50, [236, 198, 162, 255]); // head
    put(2, 0, 52, 22, 24, 82, [58, 76, 118, 255]); // leg_fl
    put(3, 0, 52, 24, 24, 80, [44, 58, 92, 255]); // leg_fr
    // Row 1: leg_bl, leg_br, tail_base, tail_tip
    put(0, 1, 50, 26, 26, 76, [66, 84, 128, 255]); // leg_bl
    put(1, 1, 50, 28, 26, 74, [48, 62, 98, 255]); // leg_br
    put(2, 1, 20, 48, 86, 26, [216, 148, 62, 255]); // tail_base
    put(3, 1, 28, 52, 72, 20, [242, 186, 88, 255]); // tail_tip

    const sheetPath = path.join(tmp, 'quadruped_parts.png');
    const outDir = path.join(tmp, 'parts-out');
    fs.writeFileSync(sheetPath, encodePng(sheet));

    const res = runCli([
      'anim', 'sheet-ingest',
      '--in', sheetPath,
      '--grid', '4x2',
      '--mode', 'parts',
      '--part-names', 'torso,head,leg_fl,leg_fr,leg_bl,leg_br,tail_base,tail_tip',
      '--matte', 'flood',
      '--key-color', '#8FA69A',
      '--out', outDir,
      '--name', 'fox_rig',
      '--json',
    ]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.parts.length, 8);
    assert.equal(report.artifacts.partsRigPreview, PARTS_RIG_PREVIEW_FILE);
    assert.equal(report.jointPreview.file, PARTS_RIG_PREVIEW_FILE);
    assert.equal(report.jointPreview.jointsChecked, 7);
    assert.equal(report.jointPreview.overlappingJoints, 7);
    assert.equal(report.jointPreview.gapCount, 0);
    assert.deepEqual(report.jointPreview.gapWarnings, []);
    assert.doesNotMatch(res.stdout, /\/Users\//);

    const previewPath = path.join(outDir, PARTS_RIG_PREVIEW_FILE);
    assert.ok(fs.existsSync(previewPath));
    const decoded = decodePng(fs.readFileSync(previewPath));
    assert.equal(decoded.width, 1040);
    assert.equal(decoded.height, 560);

    const valRes = runCli(['validate', 'sheet-ingest-report', path.join(outDir, 'sheet-ingest-report.json'), '--json']);
    assert.equal(valRes.status, 0, valRes.stdout + valRes.stderr);
    assert.equal(validateSheetIngestReport(report).ok, true);

    // P2-2: parts-manifest.json includes jointPreview and facing with zero host paths
    const manifestRaw = fs.readFileSync(path.join(outDir, 'parts-manifest.json'), 'utf8');
    assert.doesNotMatch(manifestRaw, /\/Users\//);
    const manifest = JSON.parse(manifestRaw);
    assert.equal(manifest.facing, 'left');
    assert.deepEqual(manifest.jointPreview, report.jointPreview);

    // P2-1: --facing right mirrors anatomy sockets and produces 7/7 overlaps, 0 gaps
    const rightOutDir = path.join(tmp, 'parts-right-out');
    const rightRes = runCli([
      'anim', 'sheet-ingest',
      '--in', sheetPath,
      '--grid', '4x2',
      '--mode', 'parts',
      '--part-names', 'torso,head,leg_fl,leg_fr,leg_bl,leg_br,tail_base,tail_tip',
      '--matte', 'flood',
      '--key-color', '#8FA69A',
      '--facing', 'right',
      '--out', rightOutDir,
      '--name', 'fox_right',
      '--json',
    ]);
    assert.equal(rightRes.status, 0, rightRes.stdout + rightRes.stderr);
    const rightReport = JSON.parse(rightRes.stdout);
    assert.equal(rightReport.facing, 'right');
    assert.equal(rightReport.jointPreview.jointsChecked, 7);
    assert.equal(rightReport.jointPreview.overlappingJoints, 7);
    assert.equal(rightReport.jointPreview.gapCount, 0);
    assert.equal(validateSheetIngestReport(rightReport).ok, true);
    const rightManifest = JSON.parse(fs.readFileSync(path.join(rightOutDir, 'parts-manifest.json'), 'utf8'));
    assert.equal(rightManifest.facing, 'right');
    assert.deepEqual(rightManifest.jointPreview, rightReport.jointPreview);

    // P2-1: invalid --facing exits 2
    const badFacingRes = runCli([
      'anim', 'sheet-ingest',
      '--in', sheetPath,
      '--grid', '4x2',
      '--mode', 'parts',
      '--facing', 'up',
      '--out', path.join(tmp, 'bad-facing'),
    ]);
    assert.equal(badFacingRes.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P7-B.1: short transient (<0.4s) skips BS.1770 LUFS gate, continuous periodic sine passes --loop-check, enriched verifiedFiles, space-separated --prompt', { skip: !HAS_FFMPEG }, () => {
  const tmp = makeTempDir('pilot2d-p7b1-');
  try {
    // P1-1 + P2-3a: 0.35s transient camera shutter WAV passes audio sfx (prep ON) & audio verify
    const sr = 48000;
    const nShort = Math.round(sr * 0.35);
    const shortMock = path.join(tmp, 'short-earshot.mjs');
    fs.writeFileSync(shortMock, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const outFile = process.argv[process.argv.indexOf('-o') + 1];
const sr = ${sr};
const n = ${nShort};
const d = n * 2;
const b = Buffer.alloc(44 + d);
b.write('RIFF', 0); b.writeUInt32LE(36 + d, 4); b.write('WAVE', 8);
b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
b.write('data', 36); b.writeUInt32LE(d, 40);
for (let i = 0; i < n; i++) {
  const t = i / sr;
  const s = 0.65 * Math.exp(-18 * t) * Math.min(1, t / 0.002) * Math.sin(2 * Math.PI * 1400 * t);
  b.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
}
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, b);
`, { mode: 0o755 });

    const shutterOut = path.join(tmp, 'sfx-short', 'shutter.wav');
    const sfxRes = runCli([
      'audio', 'sfx',
      '--prompt', 'crisp camera shutter click',
      '--out', shutterOut,
      '--json',
    ], { PILOT2D_EARSHOT_BIN: shortMock });
    assert.equal(sfxRes.status, 0, sfxRes.stdout + sfxRes.stderr);
    const sfxReport = JSON.parse(sfxRes.stdout);
    assert.equal(sfxReport.ok, true);
    assert.equal(validateAudioSfxReport(sfxReport).ok, true);
    const vf = sfxReport.verifiedFiles[0];
    assert.equal(vf.ok, true);
    assert.ok(typeof vf.durationSec === 'number' && vf.durationSec < 0.4, `durationSec=${vf.durationSec}`);
    assert.ok(typeof vf.peakDbfs === 'number');
    assert.ok(typeof vf.truePeakDbfs === 'number');
    assert.ok(typeof vf.clippedSampleRatio === 'number');

    const directVerify = runCli(['audio', 'verify', '--input', shutterOut, '--json']);
    assert.equal(directVerify.status, 0, directVerify.stdout + directVerify.stderr);
    const dvReport = JSON.parse(directVerify.stdout);
    assert.equal(dvReport.ok, true);
    assert.equal(dvReport.files[0].lufsCheckSkipped, true);
    assert.ok(!dvReport.findings.some((f) => f.code === 'AUDIO_LUFS_OUT_OF_RANGE'));
    assert.equal(validateAudioVerifyReport(dvReport).ok, true);

    // P1-2: exact 200-cycle 400Hz continuous 0.45*sin at 48kHz (24,000 samples, non-faded) passes <= -75 dBFS
    const nCont = 24000;
    const contSine = new Float64Array(nCont);
    for (let i = 0; i < nCont; i += 1) {
      contSine[i] = 0.45 * Math.sin((2 * Math.PI * 400 * i) / sr);
    }
    const contPath = path.join(tmp, 'cont_sine.wav');
    fs.writeFileSync(contPath, encodePcm16Wav(contSine, sr));
    const contRes = runCli(['audio', 'verify', '--input', contPath, '--loop-check', '--json']);
    assert.equal(contRes.status, 0, contRes.stdout + contRes.stderr);
    const contReport = JSON.parse(contRes.stdout);
    assert.equal(contReport.ok, true);
    assert.equal(contReport.loopCheck.passed, true);
    assert.ok(contReport.loopCheck.loopClickDb <= -75, `expected <= -75 dBFS, got ${contReport.loopCheck.loopClickDb}`);
    assert.equal(validateAudioVerifyReport(contReport).ok, true);

    // P1-2: step discontinuity (+0.8 -> -0.8) fails --loop-check exit 1
    const stepWave = new Float64Array(nCont);
    for (let i = 0; i < nCont; i += 1) {
      stepWave[i] = i < nCont / 2 ? 0.5 : -0.5;
    }
    stepWave[0] = 0.8;
    stepWave[1] = 0.8;
    stepWave[nCont - 1] = -0.8;
    stepWave[nCont - 2] = -0.8;
    const stepPath = path.join(tmp, 'step_seam.wav');
    fs.writeFileSync(stepPath, encodePcm16Wav(stepWave, sr));
    const stepRes = runCli(['audio', 'verify', '--input', stepPath, '--loop-check', '--json']);
    assert.equal(stepRes.status, 1, stepRes.stdout + stepRes.stderr);
    const stepReport = JSON.parse(stepRes.stdout);
    assert.equal(stepReport.loopCheck.passed, false);
    assert.ok(stepReport.findings.some((f) => f.code === 'AUDIO_LOOP_SEAM_CLICK'));

    // P2-3b: space-separated --prompt '--help' and --prompt '-o /tmp/evil' uniformly exit 2 INVALID_PROMPT
    for (const badPrompt of ['--help', '-o /tmp/evil']) {
      const spRes = runCli([
        'audio', 'sfx',
        '--prompt', badPrompt,
        '--out', path.join(tmp, 'sp.wav'),
        '--dry-run',
        '--json',
      ]);
      assert.equal(spRes.status, 2, `expected exit 2 for space-separated --prompt ${badPrompt}`);
      assert.equal(JSON.parse(spRes.stdout || spRes.stderr).error.code, 'INVALID_PROMPT');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Q3b: floating/hollow pivot triggers non-blocking gap warning by default and exit 1 with --strict-joints', () => {
  const tmp = makeTempDir('pilot2d-p7b-q3gap-');
  try {
    const bg = [143, 166, 154, 255];
    const cellW = 128;
    const cellH = 128;
    const sheet = createImage(2 * cellW, 1 * cellH, bg);
    // torso solid box
    fillRect(sheet, 24, 38, 80, 52, [196, 86, 68, 255]);
    // head with a gap between top crown and tiny bottom anchor dot so pivot [0.5, 0.85] lands on empty air
    fillRect(sheet, cellW + 38, 12, 52, 46, [236, 198, 162, 255]);
    fillRect(sheet, cellW + 62, 104, 4, 4, [236, 198, 162, 255]);

    const sheetPath = path.join(tmp, 'gap_parts.png');
    fs.writeFileSync(sheetPath, encodePng(sheet));

    const warnOut = path.join(tmp, 'warn-out');
    const warnRes = runCli([
      'anim', 'sheet-ingest',
      '--in', sheetPath,
      '--grid', '2x1',
      '--mode', 'parts',
      '--part-names', 'torso,head',
      '--matte', 'flood',
      '--key-color', '#8FA69A',
      '--out', warnOut,
      '--json',
    ]);
    assert.equal(warnRes.status, 0, warnRes.stdout + warnRes.stderr);
    const warnReport = JSON.parse(warnRes.stdout);
    assert.equal(warnReport.ok, true);
    assert.equal(warnReport.jointPreview.gapCount, 1);
    assert.ok(warnReport.jointPreview.gapWarnings[0].includes('PARTS_JOINT_GAP'));
    assert.equal(validateSheetIngestReport(warnReport).ok, true);

    const strictOut = path.join(tmp, 'strict-out');
    const strictRes = runCli([
      'anim', 'sheet-ingest',
      '--in', sheetPath,
      '--grid', '2x1',
      '--mode', 'parts',
      '--part-names', 'torso,head',
      '--matte', 'flood',
      '--key-color', '#8FA69A',
      '--out', strictOut,
      '--strict-joints',
      '--json',
    ]);
    assert.equal(strictRes.status, 1, strictRes.stdout + strictRes.stderr);
    const strictReport = JSON.parse(strictRes.stdout);
    assert.equal(strictReport.ok, false);
    assert.equal(strictReport.jointPreview.gapCount, 1);
    assert.equal(validateSheetIngestReport(strictReport).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
