import fs from 'node:fs';
import { Pilot2DError, spawnFileCapture } from '../security/safe-io.mjs';
import { getMattingPythonPath, getMattingVenvDir } from '../imaging/matte.mjs';
import { probeRemoteGodot } from '../drivers/godot4-remote.mjs';
import { DEFAULT_VM_NAME, probeLinuxVmSummarySync } from '../drivers/godot4-linux-vm.mjs';
import { probeExportToolchain } from '../export/templates.mjs';
import { probeFontTools } from '../asset/font-subset.mjs';
import { probeChromeSummary } from '../export/web-smoke.mjs';
import { probeEarshot } from '../asset/audio-sfx.mjs';

function probeBin(binary, args = ['--version']) {
  const res = spawnFileCapture(binary, args, { timeout: 5000 });
  if (res.error) return { found: false, version: null };
  const text = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  const firstLine = text.split('\n').find((l) => l.trim().length > 0) ?? null;
  return { found: res.status === 0, version: firstLine };
}

function findGodotBinary() {
  const candidates = ['/Applications/Godot.app/Contents/MacOS/Godot', 'godot'];
  for (const cand of candidates) {
    if (cand.startsWith('/') && !fs.existsSync(cand)) continue;
    const probe = probeBin(cand, ['--version']);
    if (probe.found) return { path: cand, version: probe.version };
  }
  return { path: null, version: null };
}

/**
 * Read-only local (and optional remote GPU) environment probe (`pilot2d doctor`).
 */
export function runDoctor({
  host = null,
  remoteGodotBin = null,
  extraBusyProcesses = undefined,
  busyProcs = undefined,
  allowBusy = false,
  vmName = DEFAULT_VM_NAME,
  dryRun = false,
  execFileImpl = undefined,
} = {}) {
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
  const ffmpegProbe = probeBin('ffmpeg', ['-version']);
  let ffmpegFilters = [];
  let ffmpegEncoders = [];
  if (ffmpegProbe.found) {
    const fRes = spawnFileCapture('ffmpeg', ['-hide_banner', '-filters'], { timeout: 5000 });
    const fText = fRes.stdout || '';
    ffmpegFilters = ['loudnorm', 'silenceremove', 'volumedetect', 'silencedetect'].filter((f) =>
      new RegExp(`\\b${f}\\b`).test(fText),
    );
    const eRes = spawnFileCapture('ffmpeg', ['-hide_banner', '-encoders'], { timeout: 5000 });
    const eText = eRes.stdout || '';
    ffmpegEncoders = ['pcm_s16le', 'libmp3lame', 'libvorbis', 'libx264'].filter((e) =>
      new RegExp(`\\b${e}\\b`).test(eText),
    );
  }
  const ffprobeProbe = probeBin('ffprobe', ['-version']);
  const godot = findGodotBinary();
  const uvProbe = probeBin('uv', ['--version']);
  const mattingPy = getMattingPythonPath();
  const mattingInstalled = fs.existsSync(mattingPy);
  let rembgReady = false;
  if (mattingInstalled) {
    const check = spawnFileCapture(mattingPy, ['-c', 'import rembg; print("ok")'], { timeout: 10000 });
    rembgReady = check.status === 0;
  }

  let remoteGodot = null;
  if (host !== null && host !== undefined) {
    remoteGodot = probeRemoteGodot({
      host,
      remoteGodotBin,
      extraBusyProcesses: extraBusyProcesses ?? busyProcs,
      allowBusy,
      dryRun,
      ...(execFileImpl ? { execFileImpl } : {}),
    });
  }

  const linuxVm = probeLinuxVmSummarySync({
    name: vmName,
    ...(execFileImpl ? { execFileImpl } : {}),
  });

  const exportToolchain = probeExportToolchain();
  const fontTools = probeFontTools();
  const chrome = probeChromeSummary();
  const earshot = probeEarshot();

  const localGuiVerifyPolicy = process.platform === 'darwin'
    ? 'blocked-by-default-use-host-or-preflight-only'
    : 'allowed';

  return {
    ok: nodeMajor >= 20 && (remoteGodot ? Boolean(remoteGodot.ok) : true),
    platform: process.platform,
    arch: process.arch,
    localGuiVerifyPolicy,
    linuxVm,
    exportToolchain,
    tools: {
      node: { found: true, version: process.version, meetsRequirement: nodeMajor >= 20 },
      ffmpeg: {
        found: ffmpegProbe.found,
        version: ffmpegProbe.version,
        filters: ffmpegFilters,
        encoders: ffmpegEncoders,
      },
      ffprobe: { found: ffprobeProbe.found, version: ffprobeProbe.version },
      godot: { found: Boolean(godot.path), version: godot.version, binary: godot.path ? 'detected' : null },
      uv: { found: uvProbe.found, version: uvProbe.version },
      mattingVenv: {
        installed: mattingInstalled,
        rembgReady,
        location: '~/.cache/pilot2d/venv',
      },
      fontTools,
      chrome,
      earshot,
    },
    ...(remoteGodot ? { remoteGodot } : {}),
  };
}

/**
 * Controlled setup helper for optional isolated matting venv (`~/.cache/pilot2d/venv`)
 * or Homebrew Godot 4 cask. Always respects `--dry-run` and requires `--yes` to execute installs.
 */
export function runSetup(target, { yes = false, dryRun = false } = {}) {
  if (target === 'matting') {
    const venvDir = getMattingVenvDir();
    const steps = [
      ['uv', ['venv', venvDir]],
      ['uv', ['pip', 'install', '--python', getMattingPythonPath(), 'rembg', 'onnxruntime']],
    ];
    if (dryRun || !yes) {
      return {
        ok: true,
        target,
        executed: false,
        dryRun: true,
        message: 'Pass --yes (without --dry-run) to create isolated ~/.cache/pilot2d/venv with rembg.',
        commands: steps.map(([bin, args]) => [bin, ...args.map((a) => a.replace(process.env.HOME || '', '~'))].join(' ')),
      };
    }
    const uv = probeBin('uv', ['--version']);
    if (!uv.found) {
      throw new Pilot2DError('uv is required for isolated matting setup but was not found on PATH.', 2, 'UV_MISSING');
    }
    for (const [bin, args] of steps) {
      const res = spawnFileCapture(bin, args, { timeout: 300_000 });
      if (res.error || res.status !== 0) {
        throw new Pilot2DError(
          `Setup command failed (${bin}): ${res.error?.message ?? (res.stderr || '').trim()}`,
          2,
          'SETUP_FAILED',
        );
      }
    }
    return {
      ok: true,
      target,
      executed: true,
      location: '~/.cache/pilot2d/venv',
      message: 'Isolated matting venv installed successfully.',
    };
  }

  if (target === 'godot') {
    const existing = findGodotBinary();
    if (existing.path) {
      return {
        ok: true,
        target,
        executed: false,
        alreadyInstalled: true,
        version: existing.version,
        message: 'Godot is already installed.',
      };
    }
    const cmd = ['brew', ['install', '--cask', 'godot']];
    if (dryRun || !yes) {
      return {
        ok: true,
        target,
        executed: false,
        dryRun: true,
        message: 'Pass --yes (without --dry-run) to install Godot via Homebrew cask.',
        commands: ['brew install --cask godot'],
      };
    }
    const res = spawnFileCapture(cmd[0], cmd[1], { timeout: 600_000 });
    if (res.error || res.status !== 0) {
      throw new Pilot2DError(
        `Homebrew Godot install failed: ${res.error?.message ?? (res.stderr || '').trim()}`,
        2,
        'SETUP_FAILED',
      );
    }
    return {
      ok: true,
      target,
      executed: true,
      message: 'Godot installed via Homebrew cask.',
    };
  }

  throw new Pilot2DError(`Unknown setup target "${target}". Expected: matting or godot`, 2, 'INVALID_TARGET');
}
