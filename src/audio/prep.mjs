import fs from 'node:fs';
import path from 'node:path';
import {
  ensureDir,
  Pilot2DError,
  resolveContainedPath,
  sanitizeFileStem,
  spawnFileCapture,
  writeFileContained,
} from '../security/safe-io.mjs';

const VALID_ROLES = new Set(['sfx', 'bgm', 'ambience']);
const VALID_FORMATS = new Set(['wav', 'mp3', 'ogg']);
const SHORT_TRANSIENT_THRESHOLD_SEC = 1.5;

function parseFloatSafe(val) {
  if (val === undefined || val === null) return null;
  const n = Number.parseFloat(String(val));
  return Number.isFinite(n) ? n : null;
}

function checkFfmpegEncoder(encoderName) {
  const res = spawnFileCapture('ffmpeg', ['-hide_banner', '-encoders']);
  if (res.error || res.status !== 0) return false;
  return new RegExp(`\\b${encoderName}\\b`).test(res.stdout || '');
}

/**
 * Probe audio metadata via ffprobe (`shell: false`).
 */
export function probeAudio(filePath) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Pilot2DError(`Audio file not found: "${filePath}"`, 2, 'ENOENT');
  }
  const res = spawnFileCapture('ffprobe', [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    resolved,
  ]);
  if (res.error) {
    throw new Pilot2DError(`ffprobe execution failed: ${res.error.message}`, 2, 'FFPROBE_MISSING');
  }
  if (res.status !== 0) {
    throw new Pilot2DError(
      `ffprobe failed on "${path.basename(resolved)}": ${(res.stderr || '').trim()}`,
      2,
      'FFPROBE_FAILED',
    );
  }
  const data = JSON.parse(res.stdout);
  const stream = (data.streams ?? []).find((s) => s.codec_type === 'audio');
  if (!stream) {
    throw new Pilot2DError(`No audio stream found in "${path.basename(resolved)}"`, 2, 'NO_AUDIO_STREAM');
  }
  return {
    durationSec: parseFloatSafe(data.format?.duration ?? stream.duration) ?? 0,
    sampleRate: Number.parseInt(stream.sample_rate, 10) || 48000,
    channels: Number.parseInt(stream.channels, 10) || 1,
    codec: stream.codec_name || 'unknown',
    bitRate: parseFloatSafe(data.format?.bit_rate ?? stream.bit_rate),
    sizeBytes: Number.parseInt(data.format?.size, 10) || fs.statSync(resolved).size,
  };
}

/**
 * Analyze volume (mean/max dB) and leading/trailing silence durations via ffmpeg.
 */
export function analyzeVolumeAndSilence(filePath, durationSec) {
  const resolved = path.resolve(filePath);
  const res = spawnFileCapture('ffmpeg', [
    '-hide_banner',
    '-i', resolved,
    '-af', 'volumedetect,silencedetect=noise=-45dB:d=0.02',
    '-f', 'null',
    '-',
  ]);
  const stderr = res.stderr || '';
  const meanMatch = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?|-inf)\s*dB/i);
  const maxMatch = stderr.match(/max_volume:\s*(-?\d+(?:\.\d+)?|-inf)\s*dB/i);

  const meanDb = meanMatch ? (meanMatch[1] === '-inf' ? -Infinity : parseFloatSafe(meanMatch[1])) : null;
  const maxDb = maxMatch ? (maxMatch[1] === '-inf' ? -Infinity : parseFloatSafe(maxMatch[1])) : null;

  const silenceEvents = [];
  const lines = stderr.split('\n');
  let openStart = null;
  for (const line of lines) {
    const startM = line.match(/silence_start:\s*(-?\d+(?:\.\d+)?)/);
    if (startM) {
      openStart = Math.max(0, parseFloatSafe(startM[1]) ?? 0);
    }
    const endM = line.match(/silence_end:\s*(-?\d+(?:\.\d+)?)\s*\|\s*silence_duration:\s*(\d+(?:\.\d+)?)/);
    if (endM) {
      const end = parseFloatSafe(endM[1]) ?? 0;
      const dur = parseFloatSafe(endM[2]) ?? 0;
      silenceEvents.push({
        start: openStart ?? Math.max(0, end - dur),
        end,
        duration: dur,
      });
      openStart = null;
    }
  }
  if (openStart !== null) {
    silenceEvents.push({
      start: openStart,
      end: durationSec,
      duration: Math.max(0, durationSec - openStart),
    });
  }

  let headSilenceSec = 0;
  let tailSilenceSec = 0;
  if (silenceEvents.length > 0 && silenceEvents[0].start <= 0.01) {
    headSilenceSec = silenceEvents[0].duration;
  }
  if (silenceEvents.length > 0) {
    const last = silenceEvents[silenceEvents.length - 1];
    if (durationSec > 0 && last.end >= durationSec - 0.02) {
      tailSilenceSec = last.duration;
    }
  }

  return {
    meanDb: Number.isFinite(meanDb) ? Number(meanDb.toFixed(2)) : meanDb,
    maxDb: Number.isFinite(maxDb) ? Number(maxDb.toFixed(2)) : maxDb,
    headSilenceSec: Number(headSilenceSec.toFixed(4)),
    tailSilenceSec: Number(tailSilenceSec.toFixed(4)),
    silenceEvents,
  };
}

/**
 * Measure EBU R128 loudness stats (loudnorm pass 1).
 */
function measureLoudnormPass1(filePath, targetLufs, preFilters = []) {
  const filters = [
    ...preFilters,
    `loudnorm=I=${targetLufs}:TP=-1.5:LRA=11:print_format=json`,
  ].join(',');
  const res = spawnFileCapture('ffmpeg', [
    '-hide_banner',
    '-i', path.resolve(filePath),
    '-af', filters,
    '-f', 'null',
    '-',
  ]);
  const stderr = res.stderr || '';
  const jsonStart = stderr.lastIndexOf('{');
  const jsonEnd = stderr.lastIndexOf('}');
  if (jsonStart < 0 || jsonEnd <= jsonStart) {
    return null;
  }
  try {
    return JSON.parse(stderr.slice(jsonStart, jsonEnd + 1));
  } catch {
    return null;
  }
}

/**
 * Prepare an audio asset for Godot 4 playback:
 *  - Probes metadata, volume, and leading/trailing silence.
 *  - Safely trims head/tail silence leaving attack/tail guard so short clicks are never chopped.
 *  - Uses 2-pass linear EBU R128 loudnorm for >= 1.5s clips, or peak gain normalization (-1.5 dBFS ceiling)
 *    for short transient SFX (< 1.5s).
 *  - Outputs 16-bit PCM .wav for `sfx`, .mp3 (`libmp3lame`) for `bgm`/`ambience`, or .ogg if requested & available.
 *  - Emits deterministic `audio-manifest.json` with relative filenames only (zero host paths).
 */
export function prepAudioAsset({
  inputPath,
  role,
  outDir,
  targetLufs = -16,
  trimSilence = false,
  format = null,
}) {
  if (!VALID_ROLES.has(role)) {
    throw new Pilot2DError(
      `Invalid audio role "${role}". Expected: sfx, bgm, or ambience`,
      2,
      'INVALID_ROLE',
    );
  }
  const chosenFormat = format ?? (role === 'sfx' ? 'wav' : 'mp3');
  if (!VALID_FORMATS.has(chosenFormat)) {
    throw new Pilot2DError(
      `Invalid audio format "${chosenFormat}". Expected: wav, mp3, or ogg`,
      2,
      'INVALID_FORMAT',
    );
  }
  if (chosenFormat === 'ogg' && !checkFfmpegEncoder('libvorbis')) {
    throw new Pilot2DError(
      'Requested output format "ogg", but ffmpeg does not include the libvorbis encoder. Use "mp3" or "wav".',
      2,
      'CODEC_UNAVAILABLE',
    );
  }
  if (chosenFormat === 'mp3' && !checkFfmpegEncoder('libmp3lame')) {
    throw new Pilot2DError(
      'Requested output format "mp3", but ffmpeg does not include the libmp3lame encoder. Use "wav".',
      2,
      'CODEC_UNAVAILABLE',
    );
  }
  if (!Number.isFinite(targetLufs) || targetLufs > 0 || targetLufs < -60) {
    throw new Pilot2DError(`Invalid --lufs value "${targetLufs}" (expected [-60, 0])`, 2, 'INVALID_LUFS');
  }

  const resolvedIn = path.resolve(inputPath);
  const inputStem = sanitizeFileStem(path.basename(resolvedIn, path.extname(resolvedIn)), 'audio');
  const outName = `${inputStem}.${chosenFormat}`;

  ensureDir(outDir);
  const outPath = resolveContainedPath(outDir, outName, {
    mustExist: false,
    rejectSymlinkLeaf: true,
  });
  const manifestPath = resolveContainedPath(outDir, 'audio-manifest.json', {
    mustExist: false,
    rejectSymlinkLeaf: true,
  });

  const beforeProbe = probeAudio(resolvedIn);
  const beforeStats = analyzeVolumeAndSilence(resolvedIn, beforeProbe.durationSec);

  const warnings = [];
  const trimFilters = [];
  if (trimSilence) {
    // Only apply silence trim if content after subtracting head+tail silence stays safely usable
    const estimatedRemaining =
      beforeProbe.durationSec - beforeStats.headSilenceSec - beforeStats.tailSilenceSec;
    if (estimatedRemaining >= 0.015) {
      // Head trim leaves 15ms pre-roll; tail trim via areverse leaves 25ms ring and preserves internal gaps.
      // detection=peak prevents over-trimming quiet natural fade-ins (e.g. rain ambience).
      trimFilters.push(
        'silenceremove=start_periods=1:start_duration=0.002:start_threshold=-45dB:start_silence=0.015:detection=peak',
      );
      trimFilters.push(
        'areverse,silenceremove=start_periods=1:start_duration=0.002:start_threshold=-45dB:start_silence=0.025:detection=peak,areverse',
      );
    } else {
      warnings.push('Skipped silence trim to avoid collapsing very short or silent clip');
    }
  }

  let normalizationMode = 'none';
  const normFilters = [];
  const isShortTransient = beforeProbe.durationSec < SHORT_TRANSIENT_THRESHOLD_SEC;

  if (!Number.isFinite(beforeStats.maxDb) || beforeStats.maxDb <= -90) {
    warnings.push('Input audio is effectively silent; skipping loudness normalization');
    normalizationMode = 'skipped-silent';
  } else if (isShortTransient) {
    // Peak ceiling normalization (-1.5 dBFS) avoids loudnorm short-window distortion on transients
    const targetPeakDb = -1.5;
    const gainDb = Math.max(-24, Math.min(24, Number((targetPeakDb - beforeStats.maxDb).toFixed(2))));
    normFilters.push(`volume=${gainDb}dB`);
    normalizationMode = `transient-peak-norm(${gainDb >= 0 ? '+' : ''}${gainDb}dB->-1.5dBFS)`;
  } else {
    const pass1 = measureLoudnormPass1(resolvedIn, targetLufs, trimFilters);
    const inputI = pass1 ? parseFloatSafe(pass1.input_i) : null;
    const inputTp = pass1 ? parseFloatSafe(pass1.input_tp) : null;
    const inputLra = pass1 ? parseFloatSafe(pass1.input_lra) : null;
    const inputThresh = pass1 ? parseFloatSafe(pass1.input_thresh) : null;
    const offset = pass1 ? parseFloatSafe(pass1.target_offset) : null;

    if (
      inputI !== null &&
      inputTp !== null &&
      inputLra !== null &&
      inputThresh !== null &&
      offset !== null
    ) {
      normFilters.push(
        `loudnorm=I=${targetLufs}:TP=-1.5:LRA=11:measured_I=${inputI}:measured_TP=${inputTp}:measured_LRA=${inputLra}:measured_thresh=${inputThresh}:offset=${offset}:linear=true`,
      );
      normalizationMode = `loudnorm-2pass-linear(I=${targetLufs},TP=-1.5,LRA=11)`;
    } else {
      normFilters.push(`loudnorm=I=${targetLufs}:TP=-1.5:LRA=11`);
      normalizationMode = `loudnorm-1pass-fallback(I=${targetLufs},TP=-1.5,LRA=11)`;
      warnings.push('2-pass loudnorm measurement unavailable; fell back to 1-pass loudnorm');
    }
  }

  const allFilters = [...trimFilters, ...normFilters];
  const ffmpegArgs = ['-y', '-hide_banner', '-i', resolvedIn];
  if (allFilters.length > 0) {
    ffmpegArgs.push('-af', allFilters.join(','));
  }
  ffmpegArgs.push('-ar', String(beforeProbe.sampleRate));

  if (chosenFormat === 'wav') {
    ffmpegArgs.push('-c:a', 'pcm_s16le');
  } else if (chosenFormat === 'mp3') {
    ffmpegArgs.push('-c:a', 'libmp3lame', '-q:a', '2');
  } else if (chosenFormat === 'ogg') {
    ffmpegArgs.push('-c:a', 'libvorbis', '-q:a', '5');
  }
  ffmpegArgs.push(outPath);

  const encRes = spawnFileCapture('ffmpeg', ffmpegArgs, { timeout: 120_000 });
  if (encRes.error || encRes.status !== 0) {
    throw new Pilot2DError(
      `ffmpeg encode failed: ${encRes.error?.message ?? (encRes.stderr || '').trim()}`,
      2,
      'FFMPEG_ENCODE_FAILED',
    );
  }

  const afterProbe = probeAudio(outPath);
  const afterStats = analyzeVolumeAndSilence(outPath, afterProbe.durationSec);

  const manifestEntry = {
    inputFile: path.basename(resolvedIn),
    outputFile: outName,
    role,
    format: chosenFormat,
    codec: afterProbe.codec,
    sampleRate: afterProbe.sampleRate,
    channels: afterProbe.channels,
    trimSilence: Boolean(trimSilence && trimFilters.length > 0),
    normalizationMode,
    targetLufs: isShortTransient ? null : targetLufs,
    before: {
      durationSec: Number(beforeProbe.durationSec.toFixed(4)),
      meanVolumeDb: beforeStats.meanDb,
      maxVolumeDb: beforeStats.maxDb,
      headSilenceSec: beforeStats.headSilenceSec,
      tailSilenceSec: beforeStats.tailSilenceSec,
    },
    after: {
      durationSec: Number(afterProbe.durationSec.toFixed(4)),
      meanVolumeDb: afterStats.meanDb,
      maxVolumeDb: afterStats.maxDb,
      headSilenceSec: afterStats.headSilenceSec,
      tailSilenceSec: afterStats.tailSilenceSec,
      sizeBytes: afterProbe.sizeBytes,
    },
    godotImportHints: {
      loop: role === 'bgm' || role === 'ambience',
      stream: role === 'bgm' || role === 'ambience',
    },
    warnings,
  };

  // Merge into existing audio-manifest.json in outDir so sequential runs accumulate cleanly
  let manifest = {
    schema: 'pilot2d://schemas/audio-manifest/v1',
    items: [],
  };
  let manifestExists = false;
  try {
    fs.lstatSync(manifestPath);
    manifestExists = true;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new Pilot2DError(`Cannot inspect audio manifest: ${err.message}`, 2, 'SYMLINK_ESCAPE');
    }
  }
  if (manifestExists) {
    const safeManifestRead = resolveContainedPath(outDir, 'audio-manifest.json', {
      mustExist: true,
      rejectSymlinkLeaf: true,
    });
    try {
      const existing = JSON.parse(fs.readFileSync(safeManifestRead, 'utf8'));
      if (existing && Array.isArray(existing.items)) {
        manifest = existing;
      }
    } catch {
      // Overwrite corrupted manifest
    }
  }
  const existingIdx = manifest.items.findIndex((it) => it.outputFile === outName);
  if (existingIdx >= 0) {
    manifest.items[existingIdx] = manifestEntry;
  } else {
    manifest.items.push(manifestEntry);
  }
  manifest.items.sort((a, b) => a.outputFile.localeCompare(b.outputFile));
  writeFileContained(outDir, 'audio-manifest.json', JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  return {
    entry: manifestEntry,
    manifestPath,
  };
}
