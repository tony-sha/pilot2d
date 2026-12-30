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
import {
  AUDIO_VERIFY_REPORT_SCHEMA_URI,
  validateAudioVerifyReport,
} from '../schema/audio-verify.mjs';

export const AUDIO_MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB
export const AUDIO_MAX_DIR_FILES = 100;
export const FFT_SIZE = 2048;

const SUPPORTED_EXTS = new Set(['.wav', '.ogg', '.mp3', '.flac']);
const CONVERT_EXTS = new Set(['.ogg', '.mp3', '.flac']);
const DB_FLOOR = -120;

export const DEFAULT_AUDIO_VERIFY_THRESHOLDS = Object.freeze({
  minLufs: -36,
  maxLufs: -6,
  maxTruePeak: -1.0,
  minSnrDb: 6,
  signalBandHz: [80, 4000],
  noiseBandHz: [6000, 18000],
  maxClipRatio: 0.005,
  maxDcOffset: 0.02,
  maxLoopClickDb: -50,
});

function defaultSpawnSyncImpl(bin, args, options = {}) {
  return spawnFileCapture(bin, args, {
    timeout: options.timeout ?? 60_000,
    maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
    encoding: options.encoding ?? 'utf8',
  });
}

function roundNum(val, digits = 3) {
  if (!Number.isFinite(val)) return DB_FLOOR;
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

/**
 * Parse a frequency band flag like "80-4000" into [lowHz, highHz].
 */
export function parseFrequencyBand(raw, label = '--band') {
  if (typeof raw !== 'string') {
    throw new Pilot2DError(`Invalid ${label}: expected "<low>-<high>" Hz`, 2, 'USAGE_ERROR');
  }
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/);
  if (!m) {
    throw new Pilot2DError(`Invalid ${label} "${raw}": expected "<low>-<high>" Hz`, 2, 'USAGE_ERROR');
  }
  const low = Number.parseFloat(m[1]);
  const high = Number.parseFloat(m[2]);
  if (!Number.isFinite(low) || !Number.isFinite(high) || low < 0 || high <= low || high > 192000) {
    throw new Pilot2DError(
      `Invalid ${label} "${raw}": require 0 <= low < high <= 192000`,
      2,
      'USAGE_ERROR',
    );
  }
  return [low, high];
}

/**
 * Pure-Node uncompressed RIFF/WAVE decoder supporting PCM 16/24/32-bit and IEEE float 32-bit
 * (including WAVE_FORMAT_EXTENSIBLE). Returns normalized float samples in [-1, 1].
 */
export function decodeWavBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) {
    throw new Pilot2DError('Malformed WAV header: file too small', 2, 'INVALID_WAV');
  }
  const riff = buf.toString('ascii', 0, 4);
  const wave = buf.toString('ascii', 8, 12);
  if (riff !== 'RIFF' || wave !== 'WAVE') {
    throw new Pilot2DError('Malformed WAV header: missing RIFF/WAVE signature', 2, 'INVALID_WAV');
  }

  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let blockAlign = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;
  let hasFmt = false;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const payloadOffset = offset + 8;
    if (payloadOffset + chunkSize > buf.length) {
      throw new Pilot2DError(`Malformed WAV chunk "${chunkId}": exceeds buffer length`, 2, 'INVALID_WAV');
    }

    if (chunkId === 'fmt ') {
      if (chunkSize < 16) {
        throw new Pilot2DError('Malformed WAV fmt chunk: size < 16', 2, 'INVALID_WAV');
      }
      audioFormat = buf.readUInt16LE(payloadOffset);
      channels = buf.readUInt16LE(payloadOffset + 2);
      sampleRate = buf.readUInt32LE(payloadOffset + 4);
      blockAlign = buf.readUInt16LE(payloadOffset + 12);
      bitsPerSample = buf.readUInt16LE(payloadOffset + 14);
      if (audioFormat === 0xfffe) {
        if (chunkSize < 40) {
          throw new Pilot2DError('Malformed extensible WAV fmt chunk: size < 40', 2, 'INVALID_WAV');
        }
        audioFormat = buf.readUInt16LE(payloadOffset + 24);
      }
      hasFmt = true;
    } else if (chunkId === 'data') {
      dataStart = payloadOffset;
      dataSize = chunkSize;
    }

    offset = payloadOffset + chunkSize + (chunkSize & 1);
  }

  if (!hasFmt || dataStart < 0) {
    throw new Pilot2DError('Malformed WAV file: missing fmt or data chunk', 2, 'INVALID_WAV');
  }
  if (channels < 1 || channels > 32 || sampleRate < 1 || sampleRate > 384000) {
    throw new Pilot2DError('Malformed WAV fmt parameters (channels/sampleRate out of range)', 2, 'INVALID_WAV');
  }
  if (bitsPerSample === 0 || bitsPerSample % 8 !== 0) {
    throw new Pilot2DError(
      `Malformed WAV fmt chunk: bitsPerSample (${bitsPerSample}) must be a positive multiple of 8`,
      2,
      'INVALID_WAV',
    );
  }

  const isPcm = audioFormat === 1 && (bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32);
  const isFloat32 = audioFormat === 3 && bitsPerSample === 32;
  if (!isPcm && !isFloat32) {
    throw new Pilot2DError(
      `Unsupported WAV format (audioFormat=${audioFormat}, bitsPerSample=${bitsPerSample}); expected PCM 16/24/32-bit or IEEE float 32-bit`,
      2,
      'INVALID_WAV',
    );
  }

  const bytesPerSample = bitsPerSample / 8;
  const expectedFrameBytes = bytesPerSample * channels;
  if (blockAlign !== expectedFrameBytes) {
    throw new Pilot2DError(
      `Malformed WAV fmt chunk: blockAlign (${blockAlign}) must equal channels * bytesPerSample (${expectedFrameBytes})`,
      2,
      'INVALID_WAV',
    );
  }
  const frameBytes = expectedFrameBytes;
  const dataEnd = dataStart + dataSize;
  if (dataEnd > buf.length) {
    throw new Pilot2DError('Malformed WAV data chunk: exceeds buffer length', 2, 'INVALID_WAV');
  }
  const frameCount = Math.floor(dataSize / frameBytes);
  const mono = new Float64Array(frameCount);
  const channelData = Array.from({ length: channels }, () => new Float64Array(frameCount));

  let sumDc = 0;
  let sumSq = 0;
  let peakAbs = 0;
  let totalChannelSamples = 0;
  let clippedSamples = 0;
  let nonFiniteSamples = 0;
  const curConsecutiveClipped = new Int32Array(channels);
  let maxConsecutiveClipped = 0;

  for (let f = 0; f < frameCount; f += 1) {
    const framePos = dataStart + f * frameBytes;
    if (framePos + expectedFrameBytes > dataEnd || framePos + expectedFrameBytes > buf.length) {
      throw new Pilot2DError('Malformed WAV data chunk: sample frame exceeds buffer bounds', 2, 'INVALID_WAV');
    }
    let chSum = 0;
    let frameHasNonFinite = false;
    for (let ch = 0; ch < channels; ch += 1) {
      const readPos = framePos + ch * bytesPerSample;
      if (readPos + bytesPerSample > dataEnd || readPos + bytesPerSample > buf.length) {
        throw new Pilot2DError('Malformed WAV data chunk: sample exceeds buffer bounds', 2, 'INVALID_WAV');
      }
      let s;
      let isFiniteSample = true;
      if (isFloat32) {
        s = buf.readFloatLE(readPos);
        if (!Number.isFinite(s)) {
          nonFiniteSamples += 1;
          isFiniteSample = false;
          frameHasNonFinite = true;
          s = 0;
        }
      } else if (bitsPerSample === 16) {
        s = buf.readInt16LE(readPos) / 32768;
      } else if (bitsPerSample === 24) {
        const b0 = buf[readPos];
        const b1 = buf[readPos + 1];
        const b2 = buf[readPos + 2];
        let v = b0 | (b1 << 8) | (b2 << 16);
        if (v & 0x800000) v -= 0x1000000;
        s = v / 8388608;
      } else {
        s = buf.readInt32LE(readPos) / 2147483648;
      }

      if (isFiniteSample) {
        const absS = Math.abs(s);
        if (absS > peakAbs) peakAbs = absS;
        if (absS >= 0.999) {
          clippedSamples += 1;
          curConsecutiveClipped[ch] += 1;
          if (curConsecutiveClipped[ch] > maxConsecutiveClipped) {
            maxConsecutiveClipped = curConsecutiveClipped[ch];
          }
        } else {
          curConsecutiveClipped[ch] = 0;
        }
        channelData[ch][f] = s;
        chSum += s;
      } else {
        curConsecutiveClipped[ch] = 0;
        channelData[ch][f] = Number.NaN;
      }
      totalChannelSamples += 1;
    }
    const m = frameHasNonFinite ? 0 : chSum / channels;
    mono[f] = m;
    sumDc += m;
    sumSq += m * m;
  }

  const durationSec = sampleRate > 0 ? frameCount / sampleRate : 0;
  const dcOffset = frameCount > 0 ? sumDc / frameCount : 0;
  const rms = frameCount > 0 ? Math.sqrt(sumSq / frameCount) : 0;
  const rmsDb = rms > 0 ? Math.max(DB_FLOOR, 20 * Math.log10(rms)) : DB_FLOOR;
  const peakDbfs = peakAbs > 0 ? Math.max(DB_FLOOR, 20 * Math.log10(peakAbs)) : DB_FLOOR;
  const clippedSampleRatio = totalChannelSamples > 0 ? clippedSamples / totalChannelSamples : 0;

  return {
    sampleRate,
    channels,
    bitDepth: bitsPerSample,
    frameCount,
    durationSec,
    mono,
    channelData,
    dcOffset,
    rmsDb,
    peakDbfs,
    clippedSampleRatio,
    clippedSamples,
    maxConsecutiveClipped,
    nonFiniteSampleCount: nonFiniteSamples,
  };
}

/**
 * Pure-Node loop-seam click detector evaluating direct wrap discontinuity and
 * linear-prediction slope discontinuity per channel across [0..N-1].
 */
export function computeLoopCheckMetrics(
  channelData,
  sampleRate,
  maxLoopClickDb = DEFAULT_AUDIO_VERIFY_THRESHOLDS.maxLoopClickDb,
  { nonFiniteSampleCount = 0 } = {},
) {
  const channels = Array.isArray(channelData) ? channelData : [];
  const sampleCount = channels.length > 0 ? (channels[0]?.length ?? 0) : 0;
  if (sampleCount < 64) {
    return {
      enabled: true,
      loopClickDb: 0,
      maxLoopClickDb,
      headRmsDb: DB_FLOOR,
      tailRmsDb: DB_FLOOR,
      sampleCount,
      passed: false,
    };
  }

  let hasNonFinite = nonFiniteSampleCount > 0;
  let seamDelta = 0;
  for (let c = 0; c < channels.length; c += 1) {
    const x = channels[c];
    const s0 = x[0];
    const s1 = x[1];
    const sLast = x[sampleCount - 1];
    const sPrev = x[sampleCount - 2];
    if (!Number.isFinite(s0) || !Number.isFinite(s1) || !Number.isFinite(sLast) || !Number.isFinite(sPrev)) {
      hasNonFinite = true;
      continue;
    }
    // Pure linear-extrapolation residual avoids false positives on continuous periodic waveforms
    const eFwd = Math.abs(s0 - (2 * sLast - sPrev));
    const eBwd = Math.abs(sLast - (2 * s0 - s1));
    const chDelta = Math.max(eFwd, eBwd);
    if (!Number.isFinite(chDelta)) {
      hasNonFinite = true;
      continue;
    }
    if (chDelta > seamDelta) seamDelta = chDelta;
  }

  const winLen = Math.max(1, Math.min(Math.floor(sampleRate * 0.01), Math.floor(sampleCount / 4)));
  let headSumSq = 0;
  let tailSumSq = 0;
  let headNonFinite = false;
  let tailNonFinite = false;
  const totalWinSamples = winLen * Math.max(1, channels.length);
  for (let c = 0; c < channels.length; c += 1) {
    const x = channels[c];
    for (let i = 0; i < winLen; i += 1) {
      const hs = x[i];
      const ts = x[sampleCount - winLen + i];
      if (!Number.isFinite(hs)) {
        headNonFinite = true;
      } else {
        headSumSq += hs * hs;
      }
      if (!Number.isFinite(ts)) {
        tailNonFinite = true;
      } else {
        tailSumSq += ts * ts;
      }
    }
  }
  if (headNonFinite || tailNonFinite) hasNonFinite = true;

  const loopClickDb = hasNonFinite
    ? 0
    : roundNum(Math.max(DB_FLOOR, Math.min(0, 20 * Math.log10(Math.max(seamDelta, 1e-6)))), 2);
  const headRms = Math.sqrt(headSumSq / totalWinSamples);
  const tailRms = Math.sqrt(tailSumSq / totalWinSamples);
  const headRmsDb = headNonFinite
    ? 0
    : roundNum(headRms > 0 ? Math.max(DB_FLOOR, Math.min(0, 20 * Math.log10(headRms))) : DB_FLOOR, 2);
  const tailRmsDb = tailNonFinite
    ? 0
    : roundNum(tailRms > 0 ? Math.max(DB_FLOOR, Math.min(0, 20 * Math.log10(tailRms))) : DB_FLOOR, 2);

  return {
    enabled: true,
    loopClickDb,
    maxLoopClickDb,
    headRmsDb,
    tailRmsDb,
    sampleCount,
    passed: !hasNonFinite && loopClickDb <= maxLoopClickDb,
  };
}

/**
 * In-place iterative radix-2 Cooley-Tukey FFT. Length must be a power of 2.
 */
export function fftRadix2(re, im) {
  const n = re.length;
  if (n <= 1 || (n & (n - 1)) !== 0) {
    throw new Pilot2DError(`FFT length must be a power of 2 (got ${n})`, 2, 'INVALID_FFT_SIZE');
  }

  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  // Iterative butterflies
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wLenRe = Math.cos(angle);
    const wLenIm = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < half; k += 1) {
        const uIdx = i + k;
        const vIdx = uIdx + half;
        const uRe = re[uIdx];
        const uIm = im[uIdx];
        const vRe = re[vIdx] * wRe - im[vIdx] * wIm;
        const vIm = re[vIdx] * wIm + im[vIdx] * wRe;
        re[uIdx] = uRe + vRe;
        im[uIdx] = uIm + vIm;
        re[vIdx] = uRe - vRe;
        im[vIdx] = uIm - vIm;
        const nextWRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }
}

/**
 * Compute averaged Hann-windowed power spectrum (N=2048, 50% hop) and band SNR.
 */
export function computeSpectralMetrics(mono, sampleRate, {
  signalBandHz = DEFAULT_AUDIO_VERIFY_THRESHOLDS.signalBandHz,
  noiseBandHz = DEFAULT_AUDIO_VERIFY_THRESHOLDS.noiseBandHz,
  fftSize = FFT_SIZE,
} = {}) {
  if (!mono || mono.length === 0 || sampleRate <= 0) {
    return { bandSnrDb: 0, peakFrequencyHz: 0, signalBandPower: 0, noiseBandPower: 0 };
  }

  const hop = fftSize >> 1;
  const halfBins = (fftSize >> 1) + 1;
  const avgPower = new Float64Array(halfBins);
  const hann = new Float64Array(fftSize);
  for (let i = 0; i < fftSize; i += 1) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (fftSize - 1)));
  }

  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  let frameCounter = 0;

  const processFrameAt = (start) => {
    for (let i = 0; i < fftSize; i += 1) {
      const idx = start + i;
      re[i] = (idx < mono.length ? mono[idx] : 0) * hann[i];
      im[i] = 0;
    }
    fftRadix2(re, im);
    for (let b = 0; b < halfBins; b += 1) {
      avgPower[b] += re[b] * re[b] + im[b] * im[b];
    }
    frameCounter += 1;
  };

  if (mono.length < fftSize) {
    processFrameAt(0);
  } else {
    for (let pos = 0; pos + fftSize <= mono.length; pos += hop) {
      processFrameAt(pos);
    }
    if (frameCounter === 0) processFrameAt(0);
  }

  const invFrames = 1 / frameCounter;
  const binHz = sampleRate / fftSize;
  const [sigLow, sigHigh] = signalBandHz;
  const [noiseLow, noiseHigh] = noiseBandHz;

  let signalBandPower = 0;
  let noiseBandPower = 0;
  let peakBin = 0;
  let peakPower = -1;

  for (let b = 0; b < halfBins; b += 1) {
    const p = avgPower[b] * invFrames;
    const freq = b * binHz;
    if (b >= 1 && p > peakPower) {
      peakPower = p;
      peakBin = b;
    }
    if (freq >= sigLow && freq <= sigHigh) {
      signalBandPower += p;
    }
    if (freq >= noiseLow && freq <= noiseHigh) {
      noiseBandPower += p;
    }
  }

  const rawSnr = 10 * Math.log10(Math.max(signalBandPower, 1e-18) / Math.max(noiseBandPower, 1e-18));
  const bandSnrDb = Math.max(DB_FLOOR, Math.min(120, rawSnr));
  const peakFrequencyHz = peakBin * binHz;

  return {
    bandSnrDb,
    peakFrequencyHz,
    signalBandPower,
    noiseBandPower,
  };
}

/**
 * Parse ffmpeg `ebur128=peak=true` summary stderr for Integrated LUFS and True Peak dBFS.
 */
export function parseEbur128Output(stderrText, samplePeakDbfs = DB_FLOOR) {
  const text = String(stderrText ?? '');
  const summaryIdx = text.lastIndexOf('Summary:');
  const section = summaryIdx >= 0 ? text.slice(summaryIdx) : text;

  const lufsMatch = section.match(/I:\s*(-?\d+(?:\.\d+)?|-inf)\s*LUFS/i);
  const peakMatch = section.match(/Peak:\s*(-?\d+(?:\.\d+)?|-inf)\s*dBFS/i);

  let integratedLufs = DB_FLOOR;
  if (lufsMatch) {
    integratedLufs = lufsMatch[1].toLowerCase() === '-inf'
      ? DB_FLOOR
      : Number.parseFloat(lufsMatch[1]);
  }
  let truePeakDbfs = samplePeakDbfs;
  if (peakMatch) {
    truePeakDbfs = peakMatch[1].toLowerCase() === '-inf'
      ? (Number.isFinite(samplePeakDbfs) ? samplePeakDbfs : DB_FLOOR)
      : Number.parseFloat(peakMatch[1]);
  }

  if (!Number.isFinite(integratedLufs)) integratedLufs = DB_FLOOR;
  if (!Number.isFinite(truePeakDbfs)) truePeakDbfs = DB_FLOOR;

  return {
    integratedLufs: Math.max(DB_FLOOR, Math.min(24, integratedLufs)),
    truePeakDbfs: Math.max(DB_FLOOR, Math.min(24, truePeakDbfs)),
    parsedLufs: Boolean(lufsMatch),
    parsedPeak: Boolean(peakMatch),
  };
}

function runEbur128(absPath, samplePeakDbfs, spawnSyncImpl) {
  const res = spawnSyncImpl('ffmpeg', [
    '-hide_banner',
    '-nostats',
    '-i', absPath,
    '-af', 'ebur128=peak=true',
    '-f', 'null',
    '-',
  ], {
    timeout: 60_000,
    encoding: 'utf8',
  });
  if (res?.error) {
    if (res.error.code === 'ENOENT') {
      throw new Pilot2DError(
        'ffmpeg not found; install ffmpeg to run EBU R128 audio verification',
        2,
        'FFMPEG_NOT_FOUND',
      );
    }
    throw new Pilot2DError(`ffmpeg ebur128 failed: ${res.error.message}`, 2, 'FFMPEG_FAILED');
  }
  if (res?.status !== 0) {
    const errText = String(res?.stderr || '').trim().slice(0, 300);
    throw new Pilot2DError(`ffmpeg ebur128 exited with code ${res?.status}: ${errText}`, 2, 'FFMPEG_FAILED');
  }
  return parseEbur128Output(res.stderr || '', samplePeakDbfs);
}

function decodeAudioFileToWavMetrics(absPath, spawnSyncImpl) {
  const ext = path.extname(absPath).toLowerCase();
  if (!CONVERT_EXTS.has(ext)) {
    const buf = fs.readFileSync(absPath);
    return decodeWavBuffer(buf);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-audio-verify-'));
  const tmpWav = path.join(tmpDir, 'decoded.wav');
  try {
    const res = spawnSyncImpl('ffmpeg', [
      '-y',
      '-hide_banner',
      '-nostats',
      '-i', absPath,
      '-c:a', 'pcm_s16le',
      '-f', 'wav',
      tmpWav,
    ], {
      timeout: 60_000,
      encoding: 'utf8',
    });
    if (res?.error) {
      if (res.error.code === 'ENOENT') {
        throw new Pilot2DError(
          'ffmpeg not found; install ffmpeg to decode compressed audio formats',
          2,
          'FFMPEG_NOT_FOUND',
        );
      }
      throw new Pilot2DError(`ffmpeg decode failed: ${res.error.message}`, 2, 'FFMPEG_FAILED');
    }
    if (res?.status !== 0) {
      throw new Pilot2DError(`ffmpeg failed to decode "${path.basename(absPath)}"`, 2, 'FFMPEG_FAILED');
    }
    const wavBuf = fs.readFileSync(tmpWav);
    return decodeWavBuffer(wavBuf);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
}

function collectAudioFiles(rootDir) {
  const realRoot = fs.realpathSync(rootDir);
  const found = [];

  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const absPath = path.join(dir, ent.name);
      const stat = fs.lstatSync(absPath);
      if (stat.isSymbolicLink()) {
        throw new Pilot2DError(
          `Path containment violation: refusing symlink "${path.relative(rootDir, absPath).replaceAll('\\', '/')}"`,
          2,
          'SYMLINK_ESCAPE',
        );
      }
      if (stat.isDirectory()) {
        walk(absPath);
      } else if (stat.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!SUPPORTED_EXTS.has(ext)) continue;
        if (found.length >= AUDIO_MAX_DIR_FILES) {
          throw new Pilot2DError(
            `Audio verify directory cap exceeded (max ${AUDIO_MAX_DIR_FILES} files)`,
            2,
            'AUDIO_COMPLEXITY_LIMIT',
          );
        }
        if (stat.size > AUDIO_MAX_FILE_BYTES) {
          throw new Pilot2DError(
            `Audio file "${ent.name}" exceeds ${AUDIO_MAX_FILE_BYTES} byte limit`,
            2,
            'AUDIO_COMPLEXITY_LIMIT',
          );
        }
        const realFile = fs.realpathSync(absPath);
        const rel = path.relative(realRoot, realFile).split(path.sep).join('/');
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new Pilot2DError('Path containment violation: audio file escapes input directory', 2, 'SYMLINK_ESCAPE');
        }
        found.push({ absPath: realFile, relPath: rel });
      }
    }
  };

  walk(rootDir);
  return found;
}

/**
 * Verify a single audio file or directory of audio files using pure-Node WAV decoding,
 * iterative radix-2 FFT band SNR, and ffmpeg EBU R128 loudness / true peak measurement.
 */
export function runAudioVerify({
  inputPath,
  outPath = null,
  minLufs = DEFAULT_AUDIO_VERIFY_THRESHOLDS.minLufs,
  maxLufs = DEFAULT_AUDIO_VERIFY_THRESHOLDS.maxLufs,
  maxTruePeak = DEFAULT_AUDIO_VERIFY_THRESHOLDS.maxTruePeak,
  minSnrDb = DEFAULT_AUDIO_VERIFY_THRESHOLDS.minSnrDb,
  signalBandHz = DEFAULT_AUDIO_VERIFY_THRESHOLDS.signalBandHz,
  noiseBandHz = DEFAULT_AUDIO_VERIFY_THRESHOLDS.noiseBandHz,
  maxClipRatio = DEFAULT_AUDIO_VERIFY_THRESHOLDS.maxClipRatio,
  maxDcOffset = DEFAULT_AUDIO_VERIFY_THRESHOLDS.maxDcOffset,
  loopCheck = false,
  maxLoopClickDb = DEFAULT_AUDIO_VERIFY_THRESHOLDS.maxLoopClickDb,
  spawnSyncImpl = defaultSpawnSyncImpl,
} = {}) {
  assertNoNullByte(inputPath, '--input');
  if (!Number.isFinite(minLufs) || !Number.isFinite(maxLufs) || minLufs > maxLufs) {
    throw new Pilot2DError('Invalid LUFS range: require minLufs <= maxLufs', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(maxTruePeak) || maxTruePeak < -120 || maxTruePeak > 12) {
    throw new Pilot2DError('--max-true-peak must be in [-120, 12]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(minSnrDb) || minSnrDb < -120 || minSnrDb > 120) {
    throw new Pilot2DError('--min-snr-db must be in [-120, 120]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(maxClipRatio) || maxClipRatio < 0 || maxClipRatio > 1) {
    throw new Pilot2DError('--max-clip-ratio must be in [0, 1]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(maxDcOffset) || maxDcOffset < 0 || maxDcOffset > 1) {
    throw new Pilot2DError('--max-dc-offset must be in [0, 1]', 2, 'USAGE_ERROR');
  }
  if (!Number.isFinite(maxLoopClickDb) || maxLoopClickDb < -90 || maxLoopClickDb > 0) {
    throw new Pilot2DError('--max-loop-click-db must be in [-90, 0]', 2, 'USAGE_ERROR');
  }

  const resolved = path.resolve(inputPath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Pilot2DError('Audio input not found for --input', 2, 'ENOENT');
    }
    throw new Pilot2DError(`Cannot inspect --input (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
  }
  if (stat.isSymbolicLink()) {
    throw new Pilot2DError('Path containment violation: refusing symlink for --input', 2, 'SYMLINK_ESCAPE');
  }

  let mode = 'file';
  let targets = [];
  const targetName = path.basename(resolved);

  if (stat.isDirectory()) {
    mode = 'dir';
    targets = collectAudioFiles(resolved);
    if (targets.length === 0) {
      throw new Pilot2DError('No supported audio files (.wav, .ogg, .mp3, .flac) found in directory', 2, 'ENOENT');
    }
  } else if (stat.isFile()) {
    const ext = path.extname(resolved).toLowerCase();
    if (!SUPPORTED_EXTS.has(ext)) {
      throw new Pilot2DError(
        `Unsupported audio extension "${ext}"; expected .wav, .ogg, .mp3, or .flac`,
        2,
        'INVALID_EXTENSION',
      );
    }
    if (stat.size > AUDIO_MAX_FILE_BYTES) {
      throw new Pilot2DError(`Audio file exceeds ${AUDIO_MAX_FILE_BYTES} byte limit`, 2, 'AUDIO_COMPLEXITY_LIMIT');
    }
    targets = [{ absPath: resolved, relPath: targetName }];
  } else {
    throw new Pilot2DError('Expected regular audio file or directory for --input', 2, 'NOT_FILE');
  }

  const files = [];
  const findings = [];
  const warnings = [];

  for (const target of targets) {
    const decoded = decodeAudioFileToWavMetrics(target.absPath, spawnSyncImpl);
    const spectral = computeSpectralMetrics(decoded.mono, decoded.sampleRate, {
      signalBandHz,
      noiseBandHz,
    });
    const ebur = runEbur128(target.absPath, decoded.peakDbfs, spawnSyncImpl);

    const fileErrors = [];
    const addErr = (code, message) => {
      fileErrors.push(code);
      findings.push({ code, file: target.relPath, message });
    };

    const isSilent = decoded.frameCount === 0 || decoded.rmsDb < -70;
    if ((decoded.nonFiniteSampleCount ?? 0) > 0) {
      addErr(
        'AUDIO_NON_FINITE_SAMPLES',
        `Detected ${decoded.nonFiniteSampleCount} non-finite (NaN/Infinity) float32 sample(s)`,
      );
    }
    if (isSilent) {
      addErr(
        'AUDIO_SILENT',
        `Audio is effectively silent (rmsDb=${roundNum(decoded.rmsDb, 2)}, frames=${decoded.frameCount})`,
      );
    }
    if (ebur.truePeakDbfs > maxTruePeak) {
      addErr(
        'AUDIO_TRUE_PEAK_EXCEEDED',
        `True peak ${roundNum(ebur.truePeakDbfs, 2)} dBFS exceeds max ${maxTruePeak} dBFS`,
      );
    }
    // BS.1770 integrated loudness requires >= 400ms gating block; skip LUFS range gate on short transients
    const lufsCheckSkipped = decoded.durationSec < 0.4;
    if (lufsCheckSkipped) {
      warnings.push(
        `Skipped BS.1770 integrated LUFS range gate for short transient "${target.relPath}" (${roundNum(decoded.durationSec, 3)}s < 0.4s); peak, true-peak, RMS, clipping, and non-finite checks still enforced`,
      );
    } else if (ebur.integratedLufs < minLufs || ebur.integratedLufs > maxLufs) {
      addErr(
        'AUDIO_LUFS_OUT_OF_RANGE',
        `Integrated loudness ${roundNum(ebur.integratedLufs, 2)} LUFS outside [${minLufs}, ${maxLufs}]`,
      );
    }
    if (spectral.bandSnrDb < minSnrDb) {
      addErr(
        'AUDIO_BAND_SNR_LOW',
        `Band SNR ${roundNum(spectral.bandSnrDb, 2)} dB below min ${minSnrDb} dB`,
      );
    }
    if (decoded.clippedSampleRatio > maxClipRatio) {
      addErr(
        'AUDIO_CLIPPING',
        `Clipped sample ratio ${roundNum(decoded.clippedSampleRatio, 5)} exceeds max ${maxClipRatio}`,
      );
    }
    if (Math.abs(decoded.dcOffset) > maxDcOffset) {
      addErr(
        'AUDIO_DC_OFFSET',
        `DC offset ${roundNum(decoded.dcOffset, 5)} exceeds max abs ${maxDcOffset}`,
      );
    }

    let fileLoopCheck;
    if (loopCheck) {
      fileLoopCheck = computeLoopCheckMetrics(decoded.channelData, decoded.sampleRate, maxLoopClickDb, {
        nonFiniteSampleCount: decoded.nonFiniteSampleCount ?? 0,
      });
      if (fileLoopCheck.sampleCount < 64) {
        addErr(
          'AUDIO_LOOP_TOO_SHORT',
          `Loop check requires at least 64 samples per channel (got ${fileLoopCheck.sampleCount})`,
        );
      } else if (!fileLoopCheck.passed) {
        addErr(
          'AUDIO_LOOP_SEAM_CLICK',
          `Loop seam click ${fileLoopCheck.loopClickDb} dBFS exceeds max ${maxLoopClickDb} dBFS (headRms=${fileLoopCheck.headRmsDb} dB, tailRms=${fileLoopCheck.tailRmsDb} dB)`,
        );
      }
    }

    files.push({
      file: target.relPath,
      ok: fileErrors.length === 0,
      sampleRate: decoded.sampleRate,
      channels: decoded.channels,
      bitDepth: decoded.bitDepth,
      durationSec: roundNum(decoded.durationSec, 4),
      rmsDb: roundNum(decoded.rmsDb, 2),
      peakDbfs: roundNum(decoded.peakDbfs, 2),
      integratedLufs: roundNum(ebur.integratedLufs, 2),
      truePeakDbfs: roundNum(ebur.truePeakDbfs, 2),
      bandSnrDb: roundNum(spectral.bandSnrDb, 2),
      peakFrequencyHz: roundNum(spectral.peakFrequencyHz, 2),
      dcOffset: roundNum(decoded.dcOffset, 5),
      clippedSampleRatio: roundNum(decoded.clippedSampleRatio, 5),
      ...(lufsCheckSkipped ? { lufsCheckSkipped: true } : {}),
      ...(fileLoopCheck ? { loopCheck: fileLoopCheck } : {}),
      errors: fileErrors,
    });
  }

  const filesPassed = files.filter((f) => f.ok).length;
  const filesFailed = files.length - filesPassed;
  const ok = findings.length === 0;

  let summaryLoopCheck;
  if (loopCheck && files.length > 0) {
    summaryLoopCheck = files.reduce((worst, f) => {
      if (!f.loopCheck) return worst;
      if (!worst) return f.loopCheck;
      if (worst.passed && !f.loopCheck.passed) return f.loopCheck;
      return f.loopCheck.loopClickDb > worst.loopClickDb ? f.loopCheck : worst;
    }, null);
  }

  const report = {
    $schema: AUDIO_VERIFY_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    ok,
    mode,
    targetName,
    thresholds: {
      minLufs,
      maxLufs,
      maxTruePeak,
      minSnrDb,
      signalBandHz: [signalBandHz[0], signalBandHz[1]],
      noiseBandHz: [noiseBandHz[0], noiseBandHz[1]],
      maxClipRatio,
      maxDcOffset,
      ...(loopCheck ? { loopCheck: true, maxLoopClickDb } : {}),
    },
    summary: {
      filesChecked: files.length,
      filesPassed,
      filesFailed,
      errorCount: findings.length,
    },
    ...(summaryLoopCheck ? { loopCheck: summaryLoopCheck } : {}),
    files,
    findings: findings.slice(0, 1000),
    warnings: warnings.slice(0, 200),
  };

  const validation = validateAudioVerifyReport(report);
  if (!validation.ok) {
    throw new Pilot2DError(
      `Generated audio-verify-report failed schema validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'INVALID_AUDIO_VERIFY_REPORT',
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
