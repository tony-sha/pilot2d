import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { prepAudioAsset } from '../src/audio/prep.mjs';

function makeWav(filePath, { durationSec, freq, amp, headSilSec = 0, tailSilSec = 0, channels = 1 }) {
  const sampleRate = 48000;
  const totalSec = headSilSec + durationSec + tailSilSec;
  const numSamples = Math.round(totalSec * sampleRate);
  const dataSize = numSamples * channels * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  const headEnd = Math.round(headSilSec * sampleRate);
  const toneEnd = headEnd + Math.round(durationSec * sampleRate);
  for (let i = 0; i < numSamples; i += 1) {
    let sample = 0;
    if (i >= headEnd && i < toneEnd) {
      sample = Math.sin((2 * Math.PI * freq * (i - headEnd)) / sampleRate) * amp;
    }
    const s16 = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
    for (let ch = 0; ch < channels; ch += 1) {
      buf.writeInt16LE(s16, 44 + (i * channels + ch) * 2);
    }
  }
  fs.writeFileSync(filePath, buf);
}

test('audio prep: 2-pass loudnorm for ambience (>=1.5s) and transient peak norm for short SFX (<1.5s)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-audio-test-'));
  try {
    const ambIn = path.join(tmp, 'amb.wav');
    const sfxIn = path.join(tmp, 'click.wav');
    const outDir = path.join(tmp, 'out');
    makeWav(ambIn, { durationSec: 2.0, freq: 220, amp: 0.03, headSilSec: 0.1, tailSilSec: 0.1, channels: 2 });
    makeWav(sfxIn, { durationSec: 0.04, freq: 1200, amp: 0.12, headSilSec: 0.02, tailSilSec: 0.2, channels: 1 });

    const amb = prepAudioAsset({
      inputPath: ambIn,
      role: 'ambience',
      outDir,
      targetLufs: -16,
      trimSilence: true,
    });
    assert.equal(amb.entry.format, 'mp3');
    assert.match(amb.entry.normalizationMode, /^loudnorm-2pass-linear/);
    assert.ok(amb.entry.after.meanVolumeDb > amb.entry.before.meanVolumeDb + 8);
    assert.ok(amb.entry.after.durationSec < amb.entry.before.durationSec);

    const sfx = prepAudioAsset({
      inputPath: sfxIn,
      role: 'sfx',
      outDir,
      trimSilence: true,
    });
    assert.equal(sfx.entry.format, 'wav');
    assert.equal(sfx.entry.codec, 'pcm_s16le');
    assert.match(sfx.entry.normalizationMode, /^transient-peak-norm/);
    assert.ok(sfx.entry.after.durationSec >= 0.04, '40ms transient must not be chopped');
    assert.ok(Math.abs(sfx.entry.after.maxVolumeDb - (-1.5)) <= 0.3);

    const manifestRaw = fs.readFileSync(path.join(outDir, 'audio-manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw);
    assert.equal(manifest.items.length, 2);
    assert.doesNotMatch(manifestRaw, /\/Users\//);

    // Ensure unavailable libvorbis fails cleanly with exitCode 2
    const encoders = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
    if (!/\blibvorbis\b/.test(encoders)) {
      assert.throws(
        () => prepAudioAsset({ inputPath: ambIn, role: 'ambience', outDir, format: 'ogg' }),
        /libvorbis/i,
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
