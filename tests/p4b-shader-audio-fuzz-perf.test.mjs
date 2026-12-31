import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  auditShaderSource,
  buildLoadingOverlayProbeExpression,
  computeHeapSlopeMbPerMin,
  computeSpectralMetrics,
  decodeWavBuffer,
  fftRadix2,
  lintLevelCollision,
  parseEbur128Output,
  parseFrequencyBand,
  parseMetricBudgetSpec,
  parseRequireOutcomeSpec,
  runAudioVerify,
  runShaderAudit,
  runSimFuzz,
  runWebPerf,
  sanitizeCustomPerfSnapshot,
  SHADER_MAX_FILE_BYTES,
  assertHeadlessSimFuzzArgs,
  summarizeFrameDeltas,
  validateAnimReport,
  validateAudioVerifyReport,
  validateFuzzScriptPath,
  validateShaderAuditReport,
  validateSimFuzzReport,
  validateWebPerfReport,
} from '../src/index.mjs';
import { scaffoldProject } from '../src/init/scaffold.mjs';
import { computeGcSettledHeapSlope } from '../src/export/web-perf.mjs';

const CLI = path.resolve('bin/pilot2d.mjs');

function runCliProc(args, env = process.env) {
  return spawnSync(process.execPath, [CLI, ...args], {
    shell: false,
    encoding: 'utf8',
    env,
    timeout: 120_000,
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWavBuffer({
  sampleRate = 48000,
  channels = 1,
  bitDepth = 16,
  isFloat = false,
  durationSec = 1.0,
  sampleFn,
}) {
  const frames = Math.round(sampleRate * durationSec);
  const bytesPerSample = bitDepth / 8;
  const dataSize = frames * channels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(isFloat ? 3 : 1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  buf.writeUInt16LE(channels * bytesPerSample, 32);
  buf.writeUInt16LE(bitDepth, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);

  let pos = 44;
  for (let i = 0; i < frames; i += 1) {
    const t = i / sampleRate;
    for (let ch = 0; ch < channels; ch += 1) {
      const s = sampleFn(t, i, ch);
      if (isFloat && bitDepth === 32) {
        buf.writeFloatLE(s, pos);
      } else if (bitDepth === 16) {
        const clamped = Math.max(-1, Math.min(1, s));
        buf.writeInt16LE(Math.round(clamped * 32767), pos);
      } else if (bitDepth === 24) {
        const clamped = Math.max(-1, Math.min(1, s));
        let v = Math.round(clamped * 8388607);
        if (v < 0) v += 0x1000000;
        buf[pos] = v & 0xff;
        buf[pos + 1] = (v >> 8) & 0xff;
        buf[pos + 2] = (v >> 16) & 0xff;
      } else if (bitDepth === 32) {
        const clamped = Math.max(-1, Math.min(1, s));
        buf.writeInt32LE(Math.round(clamped * 2147483647), pos);
      }
      pos += bytesPerSample;
    }
  }
  return buf;
}

// =====================================================================
// B1: pilot2d shader audit
// =====================================================================

test('B1: shader audit passes valid WebGL2 shader, ignores comments/strings, and validates schema', () => {
  const tmp = makeTempDir('pilot2d-b1-ok-');
  try {
    const shaderPath = path.join(tmp, 'clean.gdshader');
    const reportPath = path.join(tmp, 'shader-report.json');
    fs.writeFileSync(
      shaderPath,
      `shader_type canvas_item;
// DEPTH_TEXTURE hint_depth_texture image2D dFdxFine shader_type compute
/* float x = 1; arr[idx] */
const int MAX_TAPS = 2;
uniform float weights[2];
uniform float strength : hint_range(0, 1) = 0.5;
uniform sampler2D screen_tex : hint_screen_texture, filter_linear;

void fragment() {
\tint idx = clamp(1, 0, 3);
\tfloat w = weights[MAX_TAPS - 1];
\tvec4 c = texture(screen_tex, SCREEN_UV);
\tfloat f = 1.0 + w + float(idx);
\tCOLOR = clamp(c * f, 0.0, 1.0);
}
`,
      'utf8',
    );
    const res = runCliProc(['shader', 'audit', '--input', shaderPath, '--out', reportPath, '--json']);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(report.ok, true);
    assert.equal(report.summary.screenTexturePasses, 1);
    assert.equal(report.summary.errorCount, 0);
    assert.equal(validateShaderAuditReport(report).ok, true);
    assert.equal(fs.readFileSync(reportPath, 'utf8').includes('/Users/'), false);

    const valRes = runCliProc(['validate', 'shader-audit-report', reportPath, '--json']);
    assert.equal(valRes.status, 0, valRes.stdout);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('B1: shader audit passes templates/godot4-2d and enforces SHADER_SCREEN_TEXTURE_BUDGET on active multi-pass & shader-only dirs', () => {
  const templatesDir = path.resolve('templates/godot4-2d');
  const tplRes = runShaderAudit({ projectDir: templatesDir, maxScreenTexturePasses: 1 });
  assert.equal(tplRes.exitCode, 0, JSON.stringify(tplRes.report.findings));
  assert.equal(tplRes.report.ok, true);
  assert.equal(tplRes.report.summary.errorCount, 0);
  // demo_stage.tscn actively uses woodcut_accent_post.gdshader (1 screen pass);
  // pilot2d_transition.gdshader uses 0 screen passes; unreferenced library shaders are excluded.
  assert.equal(tplRes.report.summary.screenTexturePasses, 1);
  assert.equal(tplRes.report.shaders.filter((s) => s.screenTexture).length, 3);
  assert.equal(validateShaderAuditReport(tplRes.report).ok, true);

  // Synthetic project with 2 actively referenced screen-texture shaders MUST fail budget=1
  const synthActive = makeTempDir('pilot2d-b1-active2-');
  const synthOnly = makeTempDir('pilot2d-b1-only2-');
  try {
    const screenSrc = `shader_type canvas_item;
uniform sampler2D screen_tex : hint_screen_texture, filter_linear;
void fragment() { COLOR = texture(screen_tex, SCREEN_UV); }
`;
    fs.mkdirSync(path.join(synthActive, 'shaders'), { recursive: true });
    fs.mkdirSync(path.join(synthActive, 'scenes'), { recursive: true });
    fs.mkdirSync(path.join(synthActive, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(synthActive, 'shaders', 'pass_a.gdshader'), screenSrc, 'utf8');
    fs.writeFileSync(path.join(synthActive, 'shaders', 'pass_b.gdshader'), screenSrc, 'utf8');
    fs.writeFileSync(path.join(synthActive, 'scenes', 'main.tscn'), '[gd_scene format=3]\n[ext_resource type="Script" path="res://scripts/main.gd" id="1"]\n', 'utf8');
    fs.writeFileSync(path.join(synthActive, 'scripts', 'main.gd'), 'extends Node2D\nfunc _ready():\n\tvar a = load("res://shaders/pass_a.gdshader")\n\tvar b = load("res://shaders/pass_b.gdshader")\n', 'utf8');

    const activeFail = runShaderAudit({ projectDir: synthActive, maxScreenTexturePasses: 1 });
    assert.equal(activeFail.exitCode, 1);
    assert.equal(activeFail.report.summary.screenTexturePasses, 2);
    assert.ok(activeFail.report.findings.some((f) => f.code === 'SHADER_SCREEN_TEXTURE_BUDGET'));
    assert.equal(validateShaderAuditReport(activeFail.report).ok, true);

    const activePass = runShaderAudit({ projectDir: synthActive, maxScreenTexturePasses: 2 });
    assert.equal(activePass.exitCode, 0, JSON.stringify(activePass.report.findings));

    // Shader-only directory (no .tscn/.tres/.gd) still counts all screen-texture shaders
    fs.writeFileSync(path.join(synthOnly, 'pass_a.gdshader'), screenSrc, 'utf8');
    fs.writeFileSync(path.join(synthOnly, 'pass_b.gdshader'), screenSrc, 'utf8');
    const onlyFail = runShaderAudit({ projectDir: synthOnly, maxScreenTexturePasses: 1 });
    assert.equal(onlyFail.exitCode, 1);
    assert.equal(onlyFail.report.summary.screenTexturePasses, 2);
    assert.ok(onlyFail.report.findings.some((f) => f.code === 'SHADER_SCREEN_TEXTURE_BUDGET'));
  } finally {
    fs.rmSync(synthActive, { recursive: true, force: true });
    fs.rmSync(synthOnly, { recursive: true, force: true });
  }
});

test('B1: shader audit catches all 5 negative WebGL2 rules', () => {
  const badArray = auditShaderSource(`shader_type canvas_item;
uniform sampler2D texs[2];
uniform float arr[4];
uniform int dyn_i = 0;
void fragment() {
\tvec4 a = texture(texs[dyn_i], UV);
\tfloat b = arr[int(UV.x * 4.0)];
\tCOLOR = a * b;
}`);
  const arrayCodes = badArray.findings.filter((f) => f.code === 'SHADER_NON_CONST_ARRAY_INDEX');
  assert.ok(arrayCodes.length >= 2, `Expected >=2 non-const array index findings, got ${arrayCodes.length}`);

  const badImplicit = auditShaderSource(`shader_type canvas_item;
void fragment() {
\tfloat x = 1;
\tfloat y = clamp(UV.x, 0, 1);
\tfloat z = pow(y, 2);
\tCOLOR = vec4(x, y, z, 1.0);
}`);
  const impCodes = badImplicit.findings.filter((f) => f.code === 'SHADER_IMPLICIT_INT_FLOAT');
  assert.ok(impCodes.length >= 4, `Expected >=4 implicit int/float findings, got ${impCodes.length}`);

  const badDesktop = auditShaderSource(`shader_type compute;
uniform sampler2D dt : hint_depth_texture;
uniform sampler2D nrt : hint_normal_roughness_texture;
void fragment() {
\tvec4 a = texture(DEPTH_TEXTURE, UV);
\tvec4 b = texture(NORMAL_ROUGHNESS_TEXTURE, UV);
\tvec2 dx = dFdxFine(UV);
\tvec2 dy = dFdyFine(UV);
\timage2D img;
\tuimage2D uimg;
\tiimage2D iimg;
\tsampler2DMS ms;
}`);
  assert.ok(badDesktop.findings.filter((f) => f.code === 'SHADER_DESKTOP_ONLY_BUILTIN').length >= 10);

  const badTaps = auditShaderSource(`shader_type canvas_item;
uniform sampler2D screen_tex : hint_screen_texture;
void fragment() {
\tvec4 acc = vec4(0.0);
\tfor (int i = 0; i < 6; i++) {
\t\tfor (int j = 0; j < 3; j++) {
\t\t\tacc += texture(screen_tex, SCREEN_UV);
\t\t}
\t}
\tCOLOR = acc;
}`, { maxTextureTaps: 16 });
  assert.equal(badTaps.estimatedTextureTaps, 18);
  assert.ok(badTaps.findings.some((f) => f.code === 'SHADER_EXCESSIVE_TEXTURE_TAPS'));
  assert.ok(badTaps.findings.some((f) => f.code === 'SHADER_SCREEN_TEXTURE_IN_LOOP'));
});

test('B1: shader audit blocks symlinks, conflicting flags, wrong extension, and size cap (exit 2)', () => {
  const tmp = makeTempDir('pilot2d-b1-sec-');
  const outside = makeTempDir('pilot2d-b1-ext-');
  try {
    const extShader = path.join(outside, 'ext.gdshader');
    fs.writeFileSync(extShader, 'shader_type canvas_item;\n', 'utf8');
    const linkShader = path.join(tmp, 'link.gdshader');
    fs.symlinkSync(extShader, linkShader);

    assert.equal(runCliProc(['shader', 'audit', '--input', linkShader]).status, 2);
    assert.equal(runCliProc(['shader', 'audit', '--project', tmp]).status, 2);
    assert.equal(runCliProc(['shader', 'audit', '--project', tmp, '--input', extShader]).status, 2);
    assert.equal(runCliProc(['shader', 'audit']).status, 2);

    const badExt = path.join(tmp, 'not-shader.txt');
    fs.writeFileSync(badExt, 'hi', 'utf8');
    assert.equal(runCliProc(['shader', 'audit', '--input', badExt]).status, 2);

    const huge = path.join(tmp, 'huge.gdshader');
    fs.writeFileSync(huge, ' '.repeat(SHADER_MAX_FILE_BYTES + 16), 'utf8');
    assert.equal(runCliProc(['shader', 'audit', '--input', huge]).status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// =====================================================================
// B2: pilot2d audio verify
// =====================================================================

test('B2: WAV decoder supports PCM 16/24/32 and float32; rejects malformed headers; FFT finds exact peak', () => {
  for (const cfg of [
    { bitDepth: 16, isFloat: false },
    { bitDepth: 24, isFloat: false },
    { bitDepth: 32, isFloat: false },
    { bitDepth: 32, isFloat: true },
  ]) {
    const wav = makeWavBuffer({
      sampleRate: 48000,
      channels: 2,
      durationSec: 0.25,
      ...cfg,
      sampleFn: (t) => 0.4 * Math.sin(2 * Math.PI * 1000 * t),
    });
    const decoded = decodeWavBuffer(wav);
    assert.equal(decoded.sampleRate, 48000);
    assert.equal(decoded.channels, 2);
    assert.equal(decoded.bitDepth, cfg.bitDepth);
    const spec = computeSpectralMetrics(decoded.mono, decoded.sampleRate);
    assert.ok(Math.abs(spec.peakFrequencyHz - 1000) < 30, `Expected ~1000Hz peak, got ${spec.peakFrequencyHz}`);
    assert.ok(spec.bandSnrDb > 30, `Expected high SNR for clean sine, got ${spec.bandSnrDb}`);
  }

  assert.throws(() => decodeWavBuffer(Buffer.from('not a wav')), /INVALID_WAV|Malformed WAV/i);
  assert.throws(() => fftRadix2(new Float64Array(3), new Float64Array(3)), /power of 2/i);

  const parsedInf = parseEbur128Output('Summary:\n  Integrated loudness:\n    I: -inf LUFS\n  True peak:\n    Peak: -inf dBFS\n', -120);
  assert.equal(parsedInf.integratedLufs, -120);
  assert.equal(parsedInf.truePeakDbfs, -120);

  assert.deepEqual(parseFrequencyBand('80-4000'), [80, 4000]);
  assert.throws(() => parseFrequencyBand('4000-80'), /USAGE_ERROR|Invalid/i);
});

test('B2: live ffmpeg ebur128 + pure-Node FFT audio verify passes clean WAV and catches all 6 defects', () => {
  const tmp = makeTempDir('pilot2d-b2-live-');
  const outside = makeTempDir('pilot2d-b2-ext-');
  try {
    const cleanWav = path.join(tmp, 'clean.wav');
    const silentWav = path.join(tmp, 'silent.wav');
    const hotPeakWav = path.join(tmp, 'hot-peak.wav');
    const quietLufsWav = path.join(tmp, 'quiet-lufs.wav');
    const lowSnrWav = path.join(tmp, 'low-snr.wav');
    const clippedWav = path.join(tmp, 'clipped.wav');
    const dcWav = path.join(tmp, 'dc-offset.wav');
    const reportPath = path.join(tmp, 'audio-verify-report.json');

    // Clean 1kHz sine at -12 dBFS peak (~-15 LUFS)
    fs.writeFileSync(cleanWav, makeWavBuffer({
      durationSec: 1.5,
      sampleFn: (t) => 0.25 * Math.sin(2 * Math.PI * 1000 * t),
    }));
    // Silent
    fs.writeFileSync(silentWav, makeWavBuffer({
      durationSec: 1.0,
      sampleFn: () => 0,
    }));
    // Hot true peak (0.99 amplitude ~ -0.1 dBFS > -1.0 dBFS)
    fs.writeFileSync(hotPeakWav, makeWavBuffer({
      durationSec: 1.5,
      sampleFn: (t) => 0.99 * Math.sin(2 * Math.PI * 1000 * t),
    }));
    // Quiet LUFS (0.003 amplitude ~ -50 dBFS, still > -70 silent floor)
    fs.writeFileSync(quietLufsWav, makeWavBuffer({
      durationSec: 1.5,
      sampleFn: (t) => 0.003 * Math.sin(2 * Math.PI * 1000 * t),
    }));
    // Low SNR (10 kHz tone sitting in noise band 6000-18000)
    fs.writeFileSync(lowSnrWav, makeWavBuffer({
      durationSec: 1.5,
      sampleFn: (t) => 0.25 * Math.sin(2 * Math.PI * 10000 * t),
    }));
    // Hard clipping (square wave clamped at +-1.0)
    fs.writeFileSync(clippedWav, makeWavBuffer({
      durationSec: 1.5,
      sampleFn: (t) => (Math.sin(2 * Math.PI * 440 * t) >= 0 ? 1.0 : -1.0),
    }));
    // DC offset (+0.2)
    fs.writeFileSync(dcWav, makeWavBuffer({
      durationSec: 1.5,
      sampleFn: (t) => 0.2 + 0.25 * Math.sin(2 * Math.PI * 1000 * t),
    }));

    const okProc = runCliProc(['audio', 'verify', '--input', cleanWav, '--out', reportPath, '--json']);
    assert.equal(okProc.status, 0, okProc.stderr || okProc.stdout);
    const okRep = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(okRep.ok, true);
    assert.ok(okRep.files[0].truePeakDbfs <= -1.0);
    assert.ok(okRep.files[0].bandSnrDb >= 6);
    assert.equal(validateAudioVerifyReport(okRep).ok, true);
    assert.equal(fs.readFileSync(reportPath, 'utf8').includes('/Users/'), false);
    assert.equal(runCliProc(['validate', 'audio-verify-report', reportPath, '--json']).status, 0);

    const expectCode = (file, code) => {
      const r = runAudioVerify({ inputPath: file });
      assert.equal(r.exitCode, 1, `Expected exit 1 for ${code} on ${path.basename(file)}`);
      assert.ok(
        r.report.findings.some((f) => f.code === code),
        `Expected ${code} in ${JSON.stringify(r.report.findings)}`,
      );
      assert.equal(validateAudioVerifyReport(r.report).ok, true);
    };

    expectCode(silentWav, 'AUDIO_SILENT');
    expectCode(hotPeakWav, 'AUDIO_TRUE_PEAK_EXCEEDED');
    expectCode(quietLufsWav, 'AUDIO_LUFS_OUT_OF_RANGE');
    expectCode(lowSnrWav, 'AUDIO_BAND_SNR_LOW');
    expectCode(clippedWav, 'AUDIO_CLIPPING');
    expectCode(dcWav, 'AUDIO_DC_OFFSET');

    // Symlink blocked (exit 2)
    const extWav = path.join(outside, 'ext.wav');
    fs.copyFileSync(cleanWav, extWav);
    const symWav = path.join(tmp, 'sym.wav');
    fs.symlinkSync(extWav, symWav);
    assert.equal(runCliProc(['audio', 'verify', '--input', symWav]).status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// =====================================================================
// B3: pilot2d sim-fuzz
// =====================================================================

test('B3: sim-fuzz enforces headless guard, script containment, and shard failure gates', async () => {
  assert.throws(() => assertHeadlessSimFuzzArgs(['--path', '.']), /HEADLESS_REQUIRED|headless/i);
  assert.throws(() => assertHeadlessSimFuzzArgs(['--headless', '--path', '.']), /HEADLESS_REQUIRED|Dummy/i);
  assert.deepEqual(parseRequireOutcomeSpec('victory=10'), { name: 'victory', minCount: 10 });
  assert.throws(() => parseRequireOutcomeSpec('bad-spec'), /USAGE_ERROR|Invalid/i);

  const tmp = makeTempDir('pilot2d-b3-unit-');
  const outside = makeTempDir('pilot2d-b3-ext-');
  try {
    scaffoldProject({ targetDir: tmp, template: 'godot4-2d', force: true });
    const extGd = path.join(outside, 'evil.gd');
    fs.writeFileSync(extGd, 'extends SceneTree\n', 'utf8');
    fs.symlinkSync(extGd, path.join(tmp, 'scripts', 'link.gd'));

    assert.throws(() => validateFuzzScriptPath(tmp, 'res://../evil.gd'), /INVALID_SCRIPT_PATH|Invalid/i);
    assert.throws(() => validateFuzzScriptPath(tmp, 'res://scripts/a"b.gd'), /INVALID_SCRIPT_PATH|Invalid/i);
    assert.throws(() => validateFuzzScriptPath(tmp, 'res://scripts/link.gd'), /symlink/i);

    // Dry-run CLI test
    const dryRes = runCliProc([
      'sim-fuzz', '--project', tmp,
      '--script', 'res://scripts/pilot2d_sim_fuzz_example.gd',
      '--runs', '20', '--concurrency', '4', '--dry-run', '--json',
    ]);
    assert.equal(dryRes.status, 0, dryRes.stderr || dryRes.stdout);
    const dryJson = JSON.parse(dryRes.stdout);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.shardCount, 4);

    // Mocked negative: softlock + runtime stderr error + unreachable outcome
    const badRes = await runSimFuzz({
      projectDir: tmp,
      scriptResPath: 'res://scripts/pilot2d_sim_fuzz_example.gd',
      runs: 10,
      seedStart: 1,
      concurrency: 2,
      requireOutcomes: ['rare_win=5'],
      spawnShardImpl: async ({ plan, shardOutFile }) => {
        const runs = [];
        for (let i = 0; i < plan.seedCount; i += 1) {
          const seed = plan.seedStart + i;
          runs.push({
            seed,
            ok: seed !== 4,
            softlock: seed === 4,
            runtimeErrors: 0,
            outcomes: ['defeat'],
            steps: 10,
          });
        }
        fs.writeFileSync(shardOutFile, JSON.stringify({ runs }), 'utf8');
        return {
          exitCode: 0,
          timedOut: false,
          durationMs: 12,
          stderr: plan.index === 0 ? 'SCRIPT ERROR: division by zero\n' : '',
        };
      },
    });
    assert.equal(badRes.exitCode, 1);
    assert.deepEqual(badRes.report.softlockSeeds, [4]);
    assert.ok(badRes.report.findings.some((f) => f.code === 'SIM_FUZZ_SOFTLOCKS'));
    assert.ok(badRes.report.findings.some((f) => f.code === 'SIM_FUZZ_RUNTIME_ERRORS'));
    assert.ok(badRes.report.findings.some((f) => f.code === 'SIM_FUZZ_OUTCOME_UNREACHABLE'));
    assert.equal(validateSimFuzzReport(badRes.report).ok, true);

    // Mocked negative: missing seed -> SIM_FUZZ_SHARD_INCOMPLETE
    const incompleteRes = await runSimFuzz({
      projectDir: tmp,
      scriptResPath: 'res://scripts/pilot2d_sim_fuzz_example.gd',
      runs: 6,
      seedStart: 1,
      concurrency: 2,
      spawnShardImpl: async ({ plan, shardOutFile }) => {
        const runs = [{ seed: plan.seedStart, ok: true, softlock: false, outcomes: ['victory'], steps: 5 }];
        fs.writeFileSync(shardOutFile, JSON.stringify({ runs }), 'utf8');
        return { exitCode: 0, timedOut: false, durationMs: 5, stderr: '' };
      },
    });
    assert.equal(incompleteRes.exitCode, 1);
    assert.ok(incompleteRes.report.findings.some((f) => f.code === 'SIM_FUZZ_SHARD_INCOMPLETE'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('B3 (LIVE): 500-seed sharded headless Godot 4.8 sim-fuzz positive & seed-42 softlock negative', {
  skip: process.env.PILOT2D_TEST_LIVE_FUZZ !== '1',
}, async () => {
  const tmp = makeTempDir('pilot2d-b3-live-');
  try {
    scaffoldProject({ targetDir: tmp, template: 'godot4-2d', force: true });
    const reportPath = path.join(tmp, 'sim-fuzz-report.json');
    const pos = runCliProc([
      'sim-fuzz', '--project', tmp,
      '--script', 'res://scripts/pilot2d_sim_fuzz_example.gd',
      '--runs', '500', '--seed-start', '1', '--concurrency', '4',
      '--require-outcome', 'victory=10',
      '--out', reportPath, '--json',
    ]);
    assert.equal(pos.status, 0, pos.stderr || pos.stdout);
    const posRep = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(posRep.ok, true);
    assert.equal(posRep.runsCompleted, 500);
    assert.equal(posRep.summary.softlocks, 0);
    assert.equal(posRep.summary.runtimeErrors, 0);
    assert.equal(validateSimFuzzReport(posRep).ok, true);
    assert.equal(runCliProc(['validate', 'sim-fuzz-report', reportPath, '--json']).status, 0);

    // Negative: inject softlock on seed 42
    const exampleSrc = fs.readFileSync(path.join(tmp, 'scripts', 'pilot2d_sim_fuzz_example.gd'), 'utf8');
    const injectedSrc = exampleSrc.replace('var softlock := false', 'var softlock := (seed_val == 42)');
    fs.writeFileSync(path.join(tmp, 'scripts', 'fuzz_softlock42.gd'), injectedSrc, 'utf8');
    const neg = runCliProc([
      'sim-fuzz', '--project', tmp,
      '--script', 'res://scripts/fuzz_softlock42.gd',
      '--runs', '100', '--seed-start', '1', '--concurrency', '4', '--json',
    ]);
    assert.equal(neg.status, 1, neg.stderr || neg.stdout);
    const negRep = JSON.parse(neg.stdout);
    assert.deepEqual(negRep.softlockSeeds, [42]);
    assert.ok(negRep.findings.some((f) => f.code === 'SIM_FUZZ_SOFTLOCKS'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =====================================================================
// B4: pilot2d perf
// =====================================================================

test('B4: perf helpers validate metric budgets, OLS heap slope, frame percentiles, and sanitizer', async () => {
  assert.deepEqual(parseMetricBudgetSpec('drawCalls<=120'), { key: 'drawCalls', op: '<=', threshold: 120 });
  assert.deepEqual(parseMetricBudgetSpec('fps_min>=59.5'), { key: 'fps_min', op: '>=', threshold: 59.5 });
  assert.throws(() => parseMetricBudgetSpec('bad'), /USAGE_ERROR|Invalid/i);
  assert.throws(() => parseMetricBudgetSpec('__proto__<=1'), /USAGE_ERROR|Forbidden/i);

  // Linear growth: +10 MB over 0.5 minutes => +20 MB/min
  const mb = 1024 * 1024;
  const slopeRes = computeHeapSlopeMbPerMin([
    { tMs: 0, bytes: 10 * mb },
    { tMs: 15_000, bytes: 15 * mb },
    { tMs: 30_000, bytes: 20 * mb },
  ]);
  assert.ok(Math.abs(slopeRes.heapSlopeMbPerMin - 20) < 0.01, `Expected slope ~20, got ${slopeRes.heapSlopeMbPerMin}`);

  const frameStats = summarizeFrameDeltas([10, 12, 16, 20, 40]);
  assert.equal(frameStats.frameCount, 5);
  assert.equal(frameStats.maxFrameMs, 40);

  const cleanSnap = sanitizeCustomPerfSnapshot({
    okNum: 42,
    badNaN: Number.NaN,
    badStr: 'nope',
    ['__proto__']: 999,
    constructor: 1,
  });
  assert.equal(cleanSnap.okNum, 42);
  assert.equal(Object.prototype.hasOwnProperty.call(cleanSnap, 'badNaN'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleanSnap, '__proto__'), false);

  const tmp = makeTempDir('pilot2d-b4-unit-');
  try {
    fs.writeFileSync(path.join(tmp, 'index.html'), '<!doctype html><canvas></canvas>', 'utf8');

    // Dry-run & conflicting flags
    assert.equal(runCliProc(['perf', '--dir', tmp, '--file', path.join(tmp, 'index.html')]).status, 2);
    const dryRes = runCliProc(['perf', '--dir', tmp, '--dry-run', '--metric-budget', 'enemies<=10', '--json']);
    assert.equal(dryRes.status, 0, dryRes.stderr || dryRes.stdout);

    // Software renderer advisory (exit 0)
    const swAdv = await runWebPerf({
      webDir: tmp,
      durationMs: 1000,
      warmupMs: 0,
      maxP99FrameMs: 25,
      strictFps: false,
      metricBudgets: ['drawCalls<=50', 'entities>=2'],
      perfRunnerImpl: async () => ({
        rendererName: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))',
        frameDeltas: [40, 45, 50],
        heapSamples: [{ tMs: 0, bytes: 10 * mb }, { tMs: 1000, bytes: 10 * mb }],
        customSnapshots: [{ drawCalls: 12, entities: 5 }, { drawCalls: 18, entities: 4 }],
      }),
    });
    assert.equal(swAdv.exitCode, 0);
    assert.equal(swAdv.softwareRenderer, true);
    assert.equal(swAdv.advisories.length, 1);
    const { reportFile: _rf, exitCode: _ec, ...swAdvReport } = swAdv;
    assert.equal(validateWebPerfReport(swAdvReport).ok, true);

    // Same metrics under --strict-fps => exit 1
    const strictFail = await runWebPerf({
      webDir: tmp,
      durationMs: 1000,
      warmupMs: 0,
      maxP99FrameMs: 25,
      strictFps: true,
      metricBudgets: ['missingKey<=1', 'drawCalls<=10'],
      perfRunnerImpl: async () => ({
        rendererName: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))',
        frameDeltas: [40, 45, 50],
        heapSamples: [{ tMs: 0, bytes: 10 * mb }, { tMs: 10_000, bytes: 30 * mb }],
        customSnapshots: [{ drawCalls: 18 }],
      }),
    });
    assert.equal(strictFail.exitCode, 1);
    assert.ok(strictFail.findings.some((f) => f.code === 'PERF_FRAME_TIME_EXCEEDED'));
    assert.ok(strictFail.findings.some((f) => f.code === 'PERF_CUSTOM_METRIC_MISSING'));
    assert.ok(strictFail.findings.some((f) => f.code === 'PERF_CUSTOM_METRIC_BUDGET'));
    assert.ok(strictFail.findings.some((f) => f.code === 'PERF_HEAP_LEAK'));

    // P4-B.1: optional bootMs and gcSettled schema validation + helper coverage
    const gcClean = computeGcSettledHeapSlope({
      startBytes: 10 * mb,
      endBytes: 11 * mb,
      peakBytes: 24 * mb,
      elapsedMs: 6_000,
      heapSamples: 5,
    });
    assert.equal(gcClean.gcSettled, true);
    assert.equal(gcClean.heapPeakMb, 24);
    assert.ok(Math.abs(gcClean.heapSlopeMbPerMin - 10) < 0.01, `Expected slope ~10, got ${gcClean.heapSlopeMbPerMin}`);

    // Minimum elapsed floor (0.1s) avoids division by zero
    const gcTiny = computeGcSettledHeapSlope({
      startBytes: 10 * mb,
      endBytes: 10 * mb,
      peakBytes: 8 * mb,
      elapsedMs: 0,
      heapSamples: 2,
    });
    assert.equal(gcTiny.heapSlopeMbPerMin, 0);
    assert.equal(gcTiny.heapPeakMb, 10);

    // Optional bootMs & gcSettled accepted when valid, rejected when invalid
    const validWithBoot = { ...swAdvReport, bootMs: 1234, heap: { ...swAdvReport.heap, gcSettled: true } };
    assert.equal(validateWebPerfReport(validWithBoot).ok, true);
    assert.equal(validateWebPerfReport({ ...validWithBoot, bootMs: -1 }).ok, false);
    assert.equal(validateWebPerfReport({ ...validWithBoot, bootMs: Number.NaN }).ok, false);
    assert.equal(validateWebPerfReport({ ...validWithBoot, bootMs: '12' }).ok, false);
    assert.equal(validateWebPerfReport({ ...validWithBoot, heap: { ...validWithBoot.heap, gcSettled: 'yes' } }).ok, false);

    // Backwards-compatible when omitted
    const legacyReport = { ...swAdvReport };
    delete legacyReport.bootMs;
    delete legacyReport.heap.gcSettled;
    assert.equal(validateWebPerfReport(legacyReport).ok, true);

    // Mocked boot timeout emits PERF_BOOT_TIMEOUT (exit 1) and skips PERF_NO_FRAMES
    const bootFail = await runWebPerf({
      webDir: tmp,
      durationMs: 1000,
      warmupMs: 200,
      timeoutMs: 2000,
      perfRunnerImpl: async () => ({
        bootTimedOut: true,
        bootMs: 2005,
        canvasFound: true,
        webglDrawCalls: 0,
        loadingOverlayHidden: false,
      }),
    });
    assert.equal(bootFail.exitCode, 1);
    assert.equal(bootFail.bootMs, 2005);
    assert.ok(bootFail.findings.some((f) => f.code === 'PERF_BOOT_TIMEOUT'));
    assert.equal(bootFail.findings.some((f) => f.code === 'PERF_NO_FRAMES'), false);
    const { reportFile: _brf, exitCode: _bec, ...bootFailReport } = bootFail;
    assert.equal(validateWebPerfReport(bootFailReport).ok, true);

    // Mocked GC-settled heap slope path
    const gcRes = await runWebPerf({
      webDir: tmp,
      durationMs: 6000,
      warmupMs: 0,
      maxHeapSlopeMbPerMin: 15,
      perfRunnerImpl: async () => ({
        bootMs: 450,
        rendererName: 'ANGLE (SwiftShader)',
        frameDeltas: [16, 16, 17],
        gcSettled: true,
        heapStartBytes: 10 * mb,
        heapEndBytes: 10.5 * mb,
        heapPeakBytes: 25 * mb,
        elapsedMs: 6000,
        heapSamples: [{ tMs: 0, bytes: 10 * mb }, { tMs: 3000, bytes: 25 * mb }, { tMs: 6000, bytes: 10.5 * mb }],
      }),
    });
    assert.equal(gcRes.exitCode, 0);
    assert.equal(gcRes.bootMs, 450);
    assert.equal(gcRes.heap.gcSettled, true);
    assert.equal(gcRes.heap.heapPeakMb, 25);
    assert.ok(Math.abs(gcRes.heap.heapSlopeMbPerMin - 5) < 0.01);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('B4 (LIVE): Chrome 159 headless CDP WebGL2 perf PASS, budget breach, --strict-fps, and heap leak', {
  skip: process.env.PILOT2D_TEST_WEB_SMOKE !== '1',
}, () => {
  const tmp = makeTempDir('pilot2d-b4-live-');
  try {
    const outDir = path.join(tmp, 'out');
    const htmlPos = `<!doctype html><html><body style="margin:0"><canvas id="c" width="320" height="240"></canvas><script>
      const gl = document.getElementById('c').getContext('webgl2');
      window.__PILOT2D_PERF__ = { drawCalls: 4, entities: 12, frameCostMs: 1.5 };
      function loop() {
        if (gl) {
          gl.clearColor(0.2, 0.3, 0.4, 1.0);
          gl.clear(gl.COLOR_BUFFER_BIT);
        }
        requestAnimationFrame(loop);
      }
      requestAnimationFrame(loop);
    </script></body></html>`;
    const posFile = path.join(tmp, 'pos.html');
    fs.writeFileSync(posFile, htmlPos, 'utf8');

    const pos = runCliProc([
      'perf', '--file', posFile,
      '--warmup-ms', '400', '--duration-ms', '2000',
      '--max-p99-frame-ms', '1',
      '--metric-budget', 'drawCalls<=10',
      '--metric-budget', 'entities>=5',
      '--out', outDir, '--json',
    ]);
    assert.equal(pos.status, 0, pos.stderr || pos.stdout);
    const repPath = path.join(outDir, 'web-perf-report.json');
    const posRep = JSON.parse(fs.readFileSync(repPath, 'utf8'));
    assert.equal(posRep.ok, true);
    assert.ok(posRep.frames.frameCount > 0);
    assert.ok(typeof posRep.bootMs === 'number' && posRep.bootMs > 0, `Expected bootMs > 0, got ${posRep.bootMs}`);
    assert.equal(posRep.heap.gcSettled, true);
    assert.equal(validateWebPerfReport(posRep).ok, true);
    assert.equal(runCliProc(['validate', 'web-perf-report', repPath, '--json']).status, 0);

    // Negative: custom metric budget breach
    const badBudget = runCliProc([
      'perf', '--file', posFile,
      '--warmup-ms', '300', '--duration-ms', '1200',
      '--metric-budget', 'drawCalls<=2', '--json',
    ]);
    assert.equal(badBudget.status, 1, badBudget.stderr || badBudget.stdout);
    assert.ok(JSON.parse(badBudget.stdout).findings.some((f) => f.code === 'PERF_CUSTOM_METRIC_BUDGET'));

    // Negative: --strict-fps with impossible max-p99-frame-ms
    const badFps = runCliProc([
      'perf', '--file', posFile,
      '--warmup-ms', '300', '--duration-ms', '1200',
      '--max-p99-frame-ms', '1', '--strict-fps', '--json',
    ]);
    assert.equal(badFps.status, 1, badFps.stderr || badFps.stdout);
    assert.ok(JSON.parse(badFps.stdout).findings.some((f) => f.code === 'PERF_FRAME_TIME_EXCEEDED'));

    // Negative: intentional JS heap leak (> 25 MB/min)
    const leakFile = path.join(tmp, 'leak.html');
    fs.writeFileSync(leakFile, `<!doctype html><html><body><canvas id="c" width="160" height="120"></canvas><script>
      const gl = document.getElementById('c').getContext('webgl2');
      window.__leak = [];
      let tick = 0;
      function loop() {
        if (gl) { gl.clearColor(0.3, 0.1, 0.1, 1.0); gl.clear(gl.COLOR_BUFFER_BIT); }
        const batch = [];
        for (let i = 0; i < 4000; i += 1) {
          batch.push({ id: tick++, data: 'heap_' + i + '_' + Math.random().toString(36) });
        }
        window.__leak.push(batch);
        requestAnimationFrame(loop);
      }
      requestAnimationFrame(loop);
    </script></body></html>`, 'utf8');
    const badLeak = runCliProc([
      'perf', '--file', leakFile,
      '--warmup-ms', '300', '--duration-ms', '2500',
      '--max-heap-slope-mb-per-min', '10', '--json',
    ]);
    assert.equal(badLeak.status, 1, badLeak.stderr || badLeak.stdout);
    const badLeakRep = JSON.parse(badLeak.stdout);
    assert.equal(badLeakRep.heap.gcSettled, true);
    assert.ok(badLeakRep.findings.some((f) => f.code === 'PERF_HEAP_LEAK'));

    // P4-B.1: Delayed loading overlay + boot burst allocation + stall exits 0 without boot contamination
    const delayedFile = path.join(tmp, 'delayed-boot.html');
    fs.writeFileSync(delayedFile, `<!doctype html><html><body style="margin:0">
      <div id="status" style="position:fixed;inset:0;background:#111;color:#fff;z-index:10">Loading...</div>
      <canvas id="c" width="320" height="240"></canvas>
      <script>
        const gl = document.getElementById('c').getContext('webgl2');
        if (gl) {
          const vs = gl.createShader(gl.VERTEX_SHADER);
          gl.shaderSource(vs, 'attribute vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }');
          gl.compileShader(vs);
          const fsS = gl.createShader(gl.FRAGMENT_SHADER);
          gl.shaderSource(fsS, 'precision mediump float; void main(){ gl_FragColor = vec4(0.2, 0.8, 0.4, 1.0); }');
          gl.compileShader(fsS);
          const prog = gl.createProgram();
          gl.attachShader(prog, vs);
          gl.attachShader(prog, fsS);
          gl.linkProgram(prog);
          gl.useProgram(prog);
          const buf = gl.createBuffer();
          gl.bindBuffer(gl.ARRAY_BUFFER, buf);
          gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5,-0.5, 0.5,-0.5, 0.0,0.5]), gl.STATIC_DRAW);
          const loc = gl.getAttribLocation(prog, 'p');
          gl.enableVertexAttribArray(loc);
          gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        }
        window.__bootKeep = [];
        setTimeout(() => {
          // Simulate WASM/.pck decompression burst + 800ms main-thread boot stall
          for (let i = 0; i < 60000; i += 1) {
            window.__bootKeep.push('boot_payload_' + i);
          }
          const stallEnd = performance.now() + 800;
          while (performance.now() < stallEnd) {}
          document.getElementById('status').style.display = 'none';
          function loop() {
            if (gl) {
              gl.clearColor(0.1, 0.15, 0.2, 1.0);
              gl.clear(gl.COLOR_BUFFER_BIT);
              gl.drawArrays(gl.TRIANGLES, 0, 3);
            }
            requestAnimationFrame(loop);
          }
          requestAnimationFrame(loop);
        }, 400);
      </script></body></html>`, 'utf8');
    const delayedRes = runCliProc([
      'perf', '--file', delayedFile,
      '--warmup-ms', '300', '--duration-ms', '1500',
      '--max-heap-slope-mb-per-min', '15', '--timeout-ms', '10000', '--json',
    ]);
    assert.equal(delayedRes.status, 0, delayedRes.stderr || delayedRes.stdout);
    const delayedRep = JSON.parse(delayedRes.stdout);
    assert.equal(delayedRep.ok, true);
    assert.ok(delayedRep.bootMs >= 1000, `Expected bootMs >= 1000, got ${delayedRep.bootMs}`);
    assert.equal(delayedRep.heap.gcSettled, true);
    assert.ok(delayedRep.frames.maxFrameMs < 500, `Expected no boot stall in maxFrameMs, got ${delayedRep.frames.maxFrameMs}`);
    const { reportFile: _drf, exitCode: _dec, ...delayedReport } = delayedRep;
    assert.equal(validateWebPerfReport(delayedReport).ok, true);

    // P4-B.1: Transient-only young-gen allocation churn exits 0 (GC-settled!)
    const churnFile = path.join(tmp, 'transient-churn.html');
    fs.writeFileSync(churnFile, `<!doctype html><html><body style="margin:0"><canvas id="c" width="160" height="120"></canvas><script>
      const gl = document.getElementById('c').getContext('webgl2');
      let tick = 0;
      function loop() {
        if (gl) { gl.clearColor(0.1, 0.3, 0.5, 1.0); gl.clear(gl.COLOR_BUFFER_BIT); }
        const ephemeral = [];
        for (let i = 0; i < 6000; i += 1) {
          ephemeral.push({ id: tick++, s: 'young_gen_' + i + '_' + (i * 17) });
        }
        if (ephemeral.length === 0) console.error('impossible');
        requestAnimationFrame(loop);
      }
      requestAnimationFrame(loop);
    </script></body></html>`, 'utf8');
    const churnRes = runCliProc([
      'perf', '--file', churnFile,
      '--warmup-ms', '300', '--duration-ms', '2000',
      '--max-heap-slope-mb-per-min', '15', '--json',
    ]);
    assert.equal(churnRes.status, 0, churnRes.stderr || churnRes.stdout);
    const churnRep = JSON.parse(churnRes.stdout);
    assert.equal(churnRep.ok, true);
    assert.equal(churnRep.heap.gcSettled, true);
    assert.ok(churnRep.heap.heapSlopeMbPerMin <= 15, `Expected GC-settled slope <= 15, got ${churnRep.heap.heapSlopeMbPerMin}`);
    assert.equal(churnRep.findings.some((f) => f.code === 'PERF_HEAP_LEAK'), false);
    const { reportFile: _crf, exitCode: _cec, ...churnReport } = churnRep;
    assert.equal(validateWebPerfReport(churnReport).ok, true);

    // P4-B.1: Stuck loading overlay exits 1 with PERF_BOOT_TIMEOUT
    const stuckFile = path.join(tmp, 'stuck-overlay.html');
    fs.writeFileSync(stuckFile, `<!doctype html><html><body style="margin:0">
      <div id="status" style="position:fixed;inset:0;background:#000;color:#fff;z-index:10">Still loading</div>
      <canvas id="c" width="160" height="120"></canvas>
      <script>
        const gl = document.getElementById('c').getContext('webgl2');
        function loop() {
          if (gl) { gl.clearColor(0.2, 0.2, 0.2, 1.0); gl.clear(gl.COLOR_BUFFER_BIT); }
          requestAnimationFrame(loop);
        }
        requestAnimationFrame(loop);
      </script></body></html>`, 'utf8');
    const stuckRes = runCliProc([
      'perf', '--file', stuckFile,
      '--timeout-ms', '2000', '--warmup-ms', '300', '--duration-ms', '1000', '--json',
    ]);
    assert.equal(stuckRes.status, 1, stuckRes.stderr || stuckRes.stdout);
    const stuckRep = JSON.parse(stuckRes.stdout);
    assert.equal(stuckRep.ok, false);
    assert.ok(stuckRep.findings.some((f) => f.code === 'PERF_BOOT_TIMEOUT'));
    assert.equal(stuckRep.findings.some((f) => f.code === 'PERF_NO_FRAMES'), false);
    assert.ok(stuckRep.bootMs >= 1800, `Expected bootMs >= 1800, got ${stuckRep.bootMs}`);
    const { reportFile: _srf, exitCode: _sec, ...stuckReport } = stuckRep;
    assert.equal(validateWebPerfReport(stuckReport).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P4-B.1 (LIVE): real Godot 4.8 single-HTML WebGL2 bundle passes pilot2d perf with 0 false heap leaks', {
  skip: process.env.PILOT2D_TEST_WEB_SMOKE !== '1',
}, () => {
  const tmp = makeTempDir('pilot2d-p4b1-godot-');
  try {
    const projDir = path.join(tmp, 'proj');
    const exportDir = path.join(tmp, 'export');
    const perfOutDir = path.join(tmp, 'perf-out');

    const initRes = runCliProc(['init', projDir, '--template', 'godot4-2d', '--json']);
    assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);

    const exportRes = runCliProc([
      'export', '--project', projDir,
      '--targets', 'web', '--single-html',
      '--out', exportDir, '--json',
    ]);
    assert.equal(exportRes.status, 0, exportRes.stderr || exportRes.stdout);

    const findSingleHtml = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const hit = findSingleHtml(full);
          if (hit) return hit;
        } else if (entry.name.endsWith('-single.html')) {
          return full;
        }
      }
      return null;
    };
    const singleHtml = findSingleHtml(exportDir);
    assert.ok(singleHtml, `Expected *-single.html inside ${exportDir}`);

    const perfRes = runCliProc([
      'perf', '--file', singleHtml,
      '--warmup-ms', '1500', '--duration-ms', '4000',
      '--out', perfOutDir, '--json',
    ]);
    assert.equal(perfRes.status, 0, perfRes.stderr || perfRes.stdout);

    const repPath = path.join(perfOutDir, 'web-perf-report.json');
    const rawRep = fs.readFileSync(repPath, 'utf8');
    assert.equal(rawRep.includes('/Users/'), false);
    const rep = JSON.parse(rawRep);
    assert.equal(rep.ok, true);
    assert.ok(typeof rep.bootMs === 'number' && rep.bootMs > 0, `Expected bootMs > 0, got ${rep.bootMs}`);
    assert.equal(rep.heap.gcSettled, true);
    assert.ok(rep.frames.frameCount > 0, 'Expected RAF frames > 0');
    assert.equal(rep.findings.some((f) => f.code === 'PERF_HEAP_LEAK'), false);
    assert.equal(validateWebPerfReport(rep).ok, true);
    assert.equal(runCliProc(['validate', 'web-perf-report', repPath, '--json']).status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =====================================================================
// B5: P4-A Checker P2 Polish Regressions
// =====================================================================

test('B5: pilot2d_runner.gd applies debug_collisions_hint synchronously in _ready()', () => {
  const runnerSrc = fs.readFileSync(
    path.resolve('templates/godot4-2d/addons/pilot2d_runtime/pilot2d_runner.gd'),
    'utf8',
  );
  assert.match(runnerSrc, /func _ready\(\) -> void:[\s\S]*_apply_early_session_hints\(\)/);
  assert.match(runnerSrc, /func _apply_early_session_hints\(\) -> void:[\s\S]*get_tree\(\)\.debug_collisions_hint = true/);
});

test('B5: level-lint handles 2400-node worst-case jump parameters in < 500ms', () => {
  // 2400 standable nodes: 300 columns * 8 stacked one-way platforms (gridSize=16 -> 4800px wide x 512px tall)
  const solids = [
    { id: 'wall_l', x: 0, y: 0, w: 16, h: 512 },
    { id: 'wall_r', x: 4800, y: 0, w: 16, h: 512 },
    { id: 'floor', x: 0, y: 496, w: 4816, h: 16 },
  ];
  for (let row = 0; row < 7; row += 1) {
    solids.push({ id: `plat_${row}`, x: 16, y: 120 + row * 48, w: 4784, h: 8, oneWay: true });
  }
  const level = {
    $schema: 'pilot2d://schemas/level-collision/v1',
    schemaVersion: 1,
    bounds: { x: 0, y: 0, w: 4816, h: 512 },
    gridSize: 16,
    actor: {
      width: 12,
      height: 24,
      maxStepHeight: 16,
      maxJumpDistance: 256,
      maxJumpHeight: 192,
    },
    spawns: [{ id: 'spawn', x: 48, y: 496 }],
    goals: [{ id: 'goal', x: 4700, y: 496 }],
    solids,
    hazards: [],
    occluders: [],
  };
  const t0 = performance.now();
  const res = lintLevelCollision(level);
  const elapsedMs = performance.now() - t0;
  assert.ok(res.report.grid.standableNodesStatic >= 2000, `Expected >=2000 nodes, got ${res.report.grid.standableNodesStatic}`);
  assert.ok(elapsedMs < 500, `Expected < 500ms on 2400-node worst-case jump lint, got ${elapsedMs.toFixed(1)}ms`);
});

test('Rework P1-1: dense platform with >40 nearby standable cells finds valid goal beyond 28th candidate', () => {
  // Dense stack of 8 one-way platforms near spawn (cols 0..7 => 64 standable nodes inside jump box)
  // plus a distant goal platform ONLY reachable via jump from the left cluster (beyond the 28th candidate).
  const solids = [
    { id: 'wall_l', x: 0, y: 0, w: 16, h: 480 },
    { id: 'wall_r', x: 400, y: 0, w: 16, h: 480 },
    { id: 'floor_l', x: 16, y: 464, w: 160, h: 16 },
    { id: 'floor_r', x: 256, y: 464, w: 144, h: 16 },
  ];
  for (let row = 0; row < 7; row += 1) {
    solids.push({ id: `dense_${row}`, x: 16, y: 240 + row * 32, w: 160, h: 6, oneWay: true });
  }
  const level = {
    $schema: 'pilot2d://schemas/level-collision/v1',
    schemaVersion: 1,
    bounds: { x: 0, y: 0, w: 416, h: 480 },
    gridSize: 16,
    actor: {
      width: 12,
      height: 24,
      maxStepHeight: 8,
      maxJumpDistance: 128,
      maxJumpHeight: 160,
    },
    spawns: [{ id: 'spawn', x: 152, y: 464 }],
    goals: [{ id: 'goal', x: 272, y: 464 }],
    solids,
    hazards: [{ id: 'pit', x: 176, y: 468, w: 80, h: 12 }],
    occluders: [],
  };
  const res = lintLevelCollision(level);
  assert.equal(res.exitCode, 0, JSON.stringify(res.report.findings));
  assert.equal(res.report.ok, true);
  assert.deepEqual(res.report.goalStatus, [{ id: 'goal', status: 'static' }]);
});

test('Rework P1-2: thin 1-cell full-height wall blocks long jump (no wall tunneling)', () => {
  const level = {
    $schema: 'pilot2d://schemas/level-collision/v1',
    schemaVersion: 1,
    bounds: { x: 0, y: 0, w: 480, h: 256 },
    gridSize: 16,
    actor: {
      width: 12,
      height: 24,
      maxStepHeight: 8,
      maxJumpDistance: 256,
      maxJumpHeight: 128,
    },
    spawns: [{ id: 'spawn', x: 48, y: 240 }],
    goals: [{ id: 'goal', x: 240, y: 240 }],
    solids: [
      { id: 'wall_l', x: 0, y: 0, w: 16, h: 256 },
      { id: 'wall_r', x: 464, y: 0, w: 16, h: 256 },
      { id: 'floor', x: 0, y: 240, w: 480, h: 16 },
      // Thin 1-cell (16px wide) full-height wall between spawn and goal
      { id: 'thin_wall', x: 160, y: 0, w: 16, h: 240 },
    ],
    hazards: [],
    occluders: [],
  };
  const res = lintLevelCollision(level);
  assert.equal(res.exitCode, 1);
  assert.equal(res.report.ok, false);
  assert.ok(res.report.findings.some((f) => f.code === 'LEVEL_GOAL_UNREACHABLE'));
});

test('Rework P1-3: sim-fuzz safely rejects prototype-pollution outcome keys (exit 1 shard, exit 2 CLI flag)', async () => {
  assert.throws(() => parseRequireOutcomeSpec('constructor=1'), /INVALID_FLAGS|Forbidden/i);
  assert.throws(() => parseRequireOutcomeSpec('__proto__=1'), /INVALID_FLAGS|Forbidden/i);
  assert.throws(() => parseRequireOutcomeSpec('prototype=1'), /INVALID_FLAGS|Forbidden/i);

  const tmp = makeTempDir('pilot2d-b3-proto-');
  try {
    scaffoldProject({ targetDir: tmp, template: 'godot4-2d', force: true });
    const cliBad = runCliProc([
      'sim-fuzz', '--project', tmp,
      '--script', 'res://scripts/pilot2d_sim_fuzz_example.gd',
      '--runs', '4', '--require-outcome', 'constructor=1', '--dry-run', '--json',
    ]);
    assert.equal(cliBad.status, 2);

    const shardBad = await runSimFuzz({
      projectDir: tmp,
      scriptResPath: 'res://scripts/pilot2d_sim_fuzz_example.gd',
      runs: 3,
      seedStart: 1,
      concurrency: 1,
      spawnShardImpl: async ({ shardOutFile }) => {
        fs.writeFileSync(
          shardOutFile,
          JSON.stringify({
            runs: [
              { seed: 1, ok: true, softlock: false, outcomes: ['constructor'], steps: 4 },
              { seed: 2, ok: true, softlock: false, outcomes: ['prototype'], steps: 5 },
              { seed: 3, ok: true, softlock: false, outcomes: ['__proto__', 'victory'], steps: 6 },
            ],
          }),
          'utf8',
        );
        return { exitCode: 0, timedOut: false, durationMs: 5, stderr: '' };
      },
    });
    assert.equal(shardBad.exitCode, 1);
    assert.equal(shardBad.report.ok, false);
    assert.ok(shardBad.report.findings.some((f) => f.code === 'SIM_FUZZ_INVALID_SHARD'));
    assert.deepEqual(shardBad.report.outcomeCounts, { victory: 1 });
    assert.equal(validateSimFuzzReport(shardBad.report).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Rework P2-1 & P2-2: shader audit guards deep paren nesting and counts unbraced for-loop texture taps', () => {
  const deepOpen = '('.repeat(500);
  const deepClose = ')'.repeat(500);
  const deepShader = `shader_type canvas_item;
uniform float arr[4];
void fragment() {
\tfloat v = arr[${deepOpen}0${deepClose}];
\tCOLOR = vec4(v);
}`;
  const deepRes = auditShaderSource(deepShader);
  assert.ok(deepRes.findings.some((f) => f.code === 'SHADER_NON_CONST_ARRAY_INDEX'));

  const unbracedShader = `shader_type canvas_item;
void fragment() {
\tvec4 acc = vec4(0.0);
\tfor (int i = 0; i < 6; i++)
\t\tacc += texture(TEXTURE, UV);
\tfor (int j = 0; j < 4; j++)
\t\tfor (int k = 0; k < 3; k++)
\t\t\tacc += texture(TEXTURE, UV);
\tCOLOR = acc;
}`;
  const unbracedRes = auditShaderSource(unbracedShader, { maxTextureTaps: 16 });
  assert.equal(unbracedRes.estimatedTextureTaps, 18);
  assert.ok(unbracedRes.findings.some((f) => f.code === 'SHADER_EXCESSIVE_TEXTURE_TAPS'));
});

test('B5: web-smoke ignores <=2x2 sr-only [role="status"] and deduplicates loading overlay probe', () => {
  const expr = buildLoadingOverlayProbeExpression();
  assert.match(expr, /isRoleStatus && \(r\.width <= 2 \|\| r\.height <= 2\)/);
  const webSmokeSrc = fs.readFileSync(path.resolve('src/export/web-smoke.mjs'), 'utf8');
  const matches = webSmokeSrc.match(/const isElemOrAncestorHidden =/g) ?? [];
  assert.equal(matches.length, 1, 'Expected single deduplicated isElemOrAncestorHidden definition');
});

test('B5: parseFloatFlag rejects trailing garbage like 12abc (exit 2)', () => {
  const res = runCliProc(['anim', '--input', 'missing', '--out', 'missing', '--fps', '12abc', '--json']);
  assert.equal(res.status, 2);
  const res2 = runCliProc(['audio', 'verify', '--input', 'missing', '--min-snr-db', '6xyz', '--json']);
  assert.equal(res2.status, 2);
});

test('B5: schema/anim.mjs rejects literal ] in resRoot', () => {
  const base = {
    $schema: 'pilot2d://schemas/anim-report/v1',
    schemaVersion: 1,
    ok: true,
    inputMode: 'sheet',
    name: 'hero',
    animName: 'idle',
    frameCount: 1,
    cellSize: [16, 16],
    sheetSize: [16, 16],
    pivot: 'bottom-center',
    matte: { mode: 'none' },
    fps: 12,
    loop: true,
    resRoot: 'res://assets/[bad]',
    sheetFile: 'hero.png',
    tresFile: 'hero.tres',
    frames: [],
    metrics: { maxCentroidDriftX: 0, maxCentroidDriftY: 0, emptyFrames: [], borderBleedFrames: [] },
    warnings: [],
    errors: [],
  };
  const check = validateAnimReport(base);
  assert.equal(check.ok, false);
  assert.ok(check.errors.some((e) => e.path === '/resRoot'));
});

test('P8.2-A10: shader audit normalizes res://scripts/./helper.gd and rejects .. traversal', () => {
  const tmpDot = makeTempDir('pilot2d-p82-dot-');
  const tmpClean = makeTempDir('pilot2d-p82-clean-');
  try {
    const screenSrc = `shader_type canvas_item;
uniform sampler2D screen_tex : hint_screen_texture, filter_linear;
void fragment() { COLOR = texture(screen_tex, SCREEN_UV); }
`;
    const setupProj = (root, mainRef) => {
      fs.mkdirSync(path.join(root, 'shaders'), { recursive: true });
      fs.mkdirSync(path.join(root, 'scenes'), { recursive: true });
      fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(root, 'shaders', 'pass_a.gdshader'), screenSrc, 'utf8');
      fs.writeFileSync(
        path.join(root, 'scenes', 'main.tscn'),
        `[gd_scene format=3]\n[ext_resource type="Script" path="${mainRef}" id="1"]\n`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(root, 'scripts', 'helper.gd'),
        'extends Node2D\nfunc _ready():\n\tvar a = load("res://shaders/pass_a.gdshader")\n',
        'utf8',
      );
    };

    setupProj(tmpDot, 'res://scripts/./helper.gd');
    setupProj(tmpClean, 'res://scripts/helper.gd');

    const resDot = runShaderAudit({ projectDir: tmpDot, maxScreenTexturePasses: 1 });
    const resClean = runShaderAudit({ projectDir: tmpClean, maxScreenTexturePasses: 1 });
    assert.equal(resDot.exitCode, 0);
    assert.equal(resClean.exitCode, 0);
    assert.equal(resDot.report.summary.screenTexturePasses, resClean.report.summary.screenTexturePasses);
    assert.equal(resDot.report.summary.screenTexturePasses, 1);

    // Traversal reference with .. must NOT resolve helper.gd
    const tmpTrav = makeTempDir('pilot2d-p82-trav-');
    try {
      setupProj(tmpTrav, 'res://scripts/../scripts/helper.gd');
      const resTrav = runShaderAudit({ projectDir: tmpTrav, maxScreenTexturePasses: 1 });
      assert.equal(resTrav.exitCode, 0);
      assert.equal(resTrav.report.summary.screenTexturePasses, 0);
    } finally {
      fs.rmSync(tmpTrav, { recursive: true, force: true });
    }

    // Autoload entry using res://scripts/./helper.gd is also normalized
    const tmpAuto = makeTempDir('pilot2d-p82-auto-');
    try {
      setupProj(tmpAuto, 'res://scripts/missing.gd');
      fs.writeFileSync(
        path.join(tmpAuto, 'project.godot'),
        '[autoload]\nHelper="*res://scripts/./helper.gd"\n',
        'utf8',
      );
      const resAuto = runShaderAudit({ projectDir: tmpAuto, maxScreenTexturePasses: 1 });
      assert.equal(resAuto.exitCode, 0);
      assert.equal(resAuto.report.summary.screenTexturePasses, 1);
    } finally {
      fs.rmSync(tmpAuto, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDot, { recursive: true, force: true });
    fs.rmSync(tmpClean, { recursive: true, force: true });
  }
});
