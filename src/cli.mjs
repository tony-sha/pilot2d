import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureDir,
  Pilot2DError,
  readJsonFileSafe,
  resolveContainedPath,
  sanitizeFileStem,
  writeFileContained,
} from './security/safe-io.mjs';
import { validateArtBible } from './schema/art-bible.mjs';
import {
  ALLOWED_INPAINT_STRATEGIES,
  validateArtGenSpec,
  validateArtGenReport,
} from './schema/art-gen.mjs';
import { validateReplay } from './schema/replay.mjs';
import { validateGate } from './schema/gate.mjs';
import { validateTelemetry } from './schema/telemetry.mjs';
import {
  validateAnimFrameData,
  validateAnimReport,
  validateAnimRig,
  validateAnimRigReport,
} from './schema/anim.mjs';
import {
  validateLevelCollision,
  validateLevelLintReport,
} from './schema/level-collision.mjs';
import { buildAnimRig, buildSpriteAnimation } from './asset/anim.mjs';
import { buildSmearArtifacts } from './asset/anim-smear.mjs';
import { ingestSpriteSheet } from './asset/sheet-ingest.mjs';
import { validateSheetIngestReport } from './schema/sheet-ingest.mjs';
import { runMotionAudit } from './lint/motion-audit.mjs';
import { validateMotionAuditReport } from './schema/motion-audit.mjs';
import { prepAsset } from './asset/prep.mjs';
import { runPortraitLock } from './asset/portrait-lock.mjs';
import { runAestheticAudit } from './lint/aesthetic-audit.mjs';
import { runLevelLint } from './lint/level-lint.mjs';
import { validateExportReport } from './schema/export.mjs';
import { validateWebSmokeReport } from './schema/web-smoke.mjs';
import { validateWebSmokeActions } from './schema/web-smoke-actions.mjs';
import { validateShaderAuditReport } from './schema/shader-audit.mjs';
import { validateAudioVerifyReport } from './schema/audio-verify.mjs';
import { validateAudioSfxReport } from './schema/audio-sfx.mjs';
import { validateSimFuzzReport } from './schema/sim-fuzz.mjs';
import { validateWebPerfReport } from './schema/web-perf.mjs';
import { validatePortraitLockReport } from './schema/portrait-lock.mjs';
import { validateAestheticAuditReport } from './schema/aesthetic-audit.mjs';
import { validateDeAiReport, validateDeAiRules } from './schema/de-ai.mjs';
import { validateFontSubsetReport } from './schema/font-subset.mjs';
import { lintDeAi } from './lint/de-ai.mjs';
import { runShaderAudit } from './lint/shader-audit.mjs';
import { parseFrequencyBand, runAudioVerify } from './audio/verify.mjs';
import { runSimFuzz } from './drivers/sim-fuzz.mjs';
import { runWebPerf } from './export/web-perf.mjs';
import { runFontSubset, setupFontToolsVenv } from './asset/font-subset.mjs';
import {
  installExportTemplates,
  probeExportToolchain,
} from './export/templates.mjs';
import { exportGodot4Project } from './export/godot4-export.mjs';
import { runWebSmoke } from './export/web-smoke.mjs';
import { decodePng, encodePng } from './imaging/png.mjs';
import { applyMatte } from './imaging/matte.mjs';
import { applyPaletteCalibration } from './imaging/palette.mjs';
import { generateNormalMap } from './imaging/normal-map.mjs';
import { readJsonNoSymlinkSafe, runAssetNormalMap } from './asset/normal-map.mjs';
import { validateNormalMapReport } from './schema/normal-map.mjs';
import { buildResPath, formatCanvasTextureTres } from './imaging/godot-resources.mjs';
import { buildPairedAtlas } from './imaging/atlas.mjs';
import { runArtGen } from './asset/art-gen.mjs';
import {
  remoteComfyStatus,
  remoteComfyUp,
  remoteComfyDown,
} from './asset/comfyui-remote.mjs';
import { prepAudioAsset } from './audio/prep.mjs';
import { assertNoSymlinkAncestors, runAudioSfx } from './asset/audio-sfx.mjs';
import { evaluateRun } from './gate/evaluate.mjs';
import { composeReport } from './visual/contact-sheet.mjs';
import { runDoctor, runSetup } from './env/doctor.mjs';
import { scaffoldProject } from './init/scaffold.mjs';
import { getDriver } from './drivers/index.mjs';
import {
  resolveRemoteVerifyBusyProcs,
  validateRemoteGodotBin,
  validateRemoteRenderingDriver,
  validateRemoteWindowsDir,
  validateSyncMode,
  verifyGodot4Remote,
} from './drivers/godot4-remote.mjs';
import {
  DEFAULT_VM_CPUS,
  DEFAULT_VM_DISK,
  DEFAULT_VM_MEMORY,
  DEFAULT_VM_NAME,
  validateVerifyBackend,
  validateVmName,
  validateVmRenderingDriver,
  verifyGodot4LinuxVm,
  vmDown,
  vmSetup,
  vmStatus,
  vmUp,
} from './drivers/godot4-linux-vm.mjs';
import { validateSshHost } from './asset/comfyui-remote.mjs';

const HELP_TEXT = `pilot2d — Zero-dependency AI-agent-native 2D stylized game asset & verification CLI

Usage:
  pilot2d --version | -v
  pilot2d doctor [--host <sshHost>] [--remote-godot-bin <winPath>] [--busy-procs <csv>]
          [--allow-busy] [--dry-run] [--json]
  pilot2d setup <matting|godot> [--yes] [--dry-run] [--json]
  pilot2d validate <art-bible|replay|gate|telemetry|art-gen-spec|art-gen-report|export-report|web-smoke-report|web-smoke-actions|web-perf-report|de-ai-rules|de-ai-report|font-subset-report|anim-report|anim-rig|anim-rig-report|anim-frame-data|sheet-ingest-report|motion-audit-report|level-collision|level-lint-report|shader-audit-report|audio-verify-report|audio-sfx-report|sim-fuzz-report|portrait-lock-report|aesthetic-audit-report|normal-map-report> <file> [--json]
  pilot2d lint de-ai --project <dir> [--rules <file>] [--json]
  pilot2d aesthetic audit (--project <dir> | --input <file-or-dir>) [--screenshots <dir>]
          [--props-dir <rel>] [--backgrounds-dir <rel>] [--sprites-dir <rel>] [--out <outDir>]
          [--max-halo-pct <2.5>] [--max-seam-delta <18>] [--max-top-void-pct <35>] [--pixel-art] [--as-screenshots] [--json]
  pilot2d shader audit (--project <dir> | --input <file.gdshader>) [--max-screen-texture-passes <1>]
          [--max-texture-taps <16>] [--out <report.json>] [--json]
  pilot2d level lint <--input <level.json> | --from-tscn <scene.tscn>> [--out <report.json>] [--emit-json <out.json>] [--json]
  pilot2d anim --input <dir|sheet.png> --out <dir> [--cols <n> --rows <m>] [--name <anim-slug>]
          [--anim-name <default>] [--fps <12>] [--loop <true|false>] [--matte <none|chroma|flood>]
          [--matte-color <#ff00ff>] [--tolerance <30>] [--pivot <bottom-center|center>]
          [--align-mode <tight-bbox|preserve-cell>]
          [--padding <2>] [--res-root <res://assets/sprites>] [--emit-frames]
          [--max-drift-x <0.35>] [--max-drift-y <0.25>] [--json]
  pilot2d anim build --rig <anim-rig.json> --out <dir> [--max-jitter-px <12>]
          [--max-height-var <0.35>] [--json]
  pilot2d anim smear --from <poseA.png> --to <poseB.png> --out <dir>
          [--direction <auto|right|left|up|down>] [--streak-px <18>] [--trail-alpha <0.55>]
          [--arc-tint <#FFF3D6>] [--emit-inbetween] [--emit-hit-flash] [--json]
  pilot2d anim sheet-ingest --in <sheet.png|jpg|jpeg|webp> --grid <cols>x<rows> --out <outDir>
          [--mode <frames|parts>] [--part-names <csv>] [--key-color <#RRGGBB|auto>]
          [--matte <flood|chroma|none>] [--tolerance <24>] [--feather <18>] [--clean-pockets]
          [--fps <10>] [--name <animName>] [--anchor <bottom-center|center>] [--trim-height-lock]
          [--slice-frames <range>] [--no-loop] [--treadmill-speed <120>] [--facing <left|right>] [--strict-joints] [--json]
  pilot2d anim audit-motion --frames-dir <dir> --actor-boxes <boxes.json> --out <outDir>
          [--min-displacement-px <24>] [--min-internal-diff-pct <2.5>] [--fps <10>] [--json]
  pilot2d font setup [--dry-run] [--json]
  pilot2d font subset --project <dir> --font <path> [--symbols-font <path>]
          [--license-file <path>] [--symbols-license-file <path>] --out <dir>
          [--scan <globCsv>] [--include-ascii | --no-include-ascii] [--extra-chars <str>]
          [--allow-unverified-license] [--dry-run] [--json]
  pilot2d templates <status|install> [--godot-bin <path>] [--templates-url <httpsUrl>]
          [--force] [--dry-run] [--json]
  pilot2d export --project <dir> --targets <web,macos,windows,ios,android|all>
          [--out <dir>] [--mode release|debug] [--slug <ascii>] [--app-id <rev.dns>] [--version <x.y.z>]
          [--web-theme default|minimal|noir] [--web-shell <htmlPath>] [--web-max-gzip-mb <n>] [--single-html]
          [--embed-pck] [--apple-team-id <id>] [--apple-sign-identity <id>]
          [--no-ios-sim-build] [--android-format apk|aab] [--android-keystore <path>]
          [--android-key-alias <alias>] [--include-filter <globCsv>] [--exclude-filter <globCsv>]
          [--java-home <dir>] [--android-sdk <dir>] [--godot-bin <path>] [--dry-run] [--json]
  pilot2d web smoke <--dir <webExportDir> | --file <single.html>> --out <dir> [--timeout-ms 30000]
          [--settle-ms 1500] [--actions <steps.json>] [--action-timeout-ms <ms>]
          [--coop-coep] [--sandbox-iframe] [--chrome-bin <path>] [--dry-run] [--json]
  pilot2d asset gen --spec <file> [--out <dir>] [--backend mock|comfyui-local|comfyui-remote]
          [--endpoint <url>] [--host <sshHost>] [--port 8188] [--comfy-dir <winPath>]
          [--busy-procs <csv>] [--seed <n>] [--candidates 1..4] [--select 0..3]
          [--inpaint-strategy latent-noise-mask|vae-encode-inpaint]
          [--workflow-override <json>] [--timeout-ms 300000]
          [--prep --art-bible <file> [--matte chroma|flood|ai|none] [--godot-tres] [--res-root res://...]]
          [--dry-run] [--json]
  pilot2d asset prep <input.png> --art-bible <file> --out <dir>
          [--matte chroma|flood|ai|none] [--key-color #RRGGBB|auto] [--feather <0..120>]
          [--tolerance <0..255>] [--clean-pockets] [--normal-y opengl|directx] [--godot-tres] [--res-root res://...] [--json]
  pilot2d asset portrait-lock --base <base.png> --variants <v1.png,v2.png,...> --out <outDir>
          [--mode <patch|verify>] [--canvas <WxH>] [--eye-line-y <px|0..1>] [--face-roi <x,y,w,h>]
          [--feather <4>] [--max-outside-delta <0>] [--no-zoom] [--json]
  pilot2d asset normal-map --input <sprite.png|dir> --out <out.png|dir>
          [--suffix <_n>] [--volume <0.65>] [--detail <0.35>] [--strength <2.2>] [--bevel-px <24>]
          [--invert-y] [--report <file>] [--json]
  pilot2d asset atlas <dir> --out <dir> [--extrude 2] [--format godot|generic] [--json]
  pilot2d comfy <status|up|down> --host <host> [--comfy-dir <winPath>]
          [--port 8188] [--busy-procs <csv>] [--dry-run] [--json]
  pilot2d vm <status|setup|up|down> [--name pilot2d-verify] [--cpus 4]
          [--memory 4GiB] [--disk 12GiB] [--dry-run] [--json]
  pilot2d audio prep <input> --role <sfx|bgm|ambience> --out <dir>
          [--lufs -16] [--trim-silence] [--format wav|mp3|ogg] [--json]
  pilot2d audio sfx --prompt "<desc>" --out <file.wav|ogg> [--count <1..5>]
          [--no-prep] [--no-verify] [--earshot-bin <bin>] [--dry-run] [--json]
  pilot2d audio verify --input <file|dir> [--out <report.json>] [--min-lufs <-36>] [--max-lufs <-6>]
          [--max-true-peak <-1.0>] [--min-snr-db <6>] [--signal-band <80-4000>] [--noise-band <6000-18000>]
          [--max-clip-ratio <0.005>] [--max-dc-offset <0.02>] [--loop-check] [--max-loop-click-db <-50>] [--json]
  pilot2d sim-fuzz --project <dir> --script <res://path/to/fuzz.gd> --runs <500> [--seed-start <1>]
          [--concurrency <auto|1..16>] [--max-softlocks <0>] [--max-runtime-errors <0>]
          [--require-outcome <name=minCount>]... [--timeout-ms <60000>] [--out <report.json>] [--dry-run] [--json]
  pilot2d perf (--dir <webDir> | --file <single.html>) [--script <replay-v2.json>]
          [--duration-ms <6000>] [--warmup-ms <1500>] [--max-heap-slope-mb-per-min <25>]
          [--max-p99-frame-ms <25>] [--strict-fps] [--metric-budget <key<=val|key>=val>]...
          [--timeout-ms <45000>] [--out <outDir>] [--dry-run] [--json]
  pilot2d evaluate <telemetry.json> --gate <gate.json>
          [--art-bible <file>] [--replay <file>] [--frames-dir <dir>] [--strict-fps] [--json]
  pilot2d compose <telemetry.json> --frames-dir <dir> --out-dir <dir>
          [--gate-result <file>] [--replay <file>] [--video] [--json]
  pilot2d init <dir> --template godot4-2d [--resolution 1920x1080] [--force] [--json]
  pilot2d verify --project <dir> --script <replay.json> --gate <gate.json>
          [--art-bible <file>] [--out <dir>] [--driver godot4]
          [--backend auto|local|linux-vm] [--vm-name pilot2d-verify]
          [--vm-rendering-driver auto|opengl3|vulkan] [--vm-auto-stop] [--strict-fps]
          [--host <sshHost>] [--remote-dir <winPath>] [--remote-godot-bin <winPath>]
          [--remote-rendering-driver auto|vulkan|d3d12|opengl3] [--sync-mode delta|full]
          [--busy-procs <csv>] [--allow-busy] [--preflight-only] [--allow-local-gui]
          [--debug-overlay] [--debug-collisions]
          [--no-de-ai] [--de-ai-rules <file>]
          [--dry-run] [--warmup-frames <n>] [--timeout-ms 60000] [--godot-bin <path>]
          [--video] [--json]

Exit codes:
  0  Pass
  1  Validation or gate failure
  2  Usage or runtime error
`;

function parseArgs(argv) {
  const positionals = [];
  const flags = new Map();
  const multiFlags = new Map();
  const recordFlag = (key, val) => {
    flags.set(key, val);
    if (typeof val === 'string') {
      if (!multiFlags.has(key)) multiFlags.set(key, []);
      multiFlags.get(key).push(val);
    }
  };
  let i = 0;
  while (i < argv.length) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        recordFlag(token.slice(2, eqIdx), token.slice(eqIdx + 1));
        i += 1;
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (key === 'prompt' && next !== undefined) {
          // Always consume the next token as --prompt value so leading-dash inputs reach validateSfxPrompt
          recordFlag(key, next);
          i += 2;
        } else if (
          key === 'json' ||
          key === 'yes' ||
          key === 'dry-run' ||
          key === 'godot-tres' ||
          key === 'trim-silence' ||
          key === 'video' ||
          key === 'force' ||
          key === 'dither' ||
          key === 'prep' ||
          key === 'allow-busy' ||
          key === 'preflight-only' ||
          key === 'allow-local-gui' ||
          key === 'debug-overlay' ||
          key === 'debug-collisions' ||
          key === 'emit-frames' ||
          key === 'emit-inbetween' ||
          key === 'emit-hit-flash' ||
          key === 'vm-auto-stop' ||
          key === 'strict-fps' ||
          key === 'embed-pck' ||
          key === 'no-ios-sim-build' ||
          key === 'no-de-ai' ||
          key === 'include-ascii' ||
          key === 'no-include-ascii' ||
          key === 'allow-unverified-license' ||
          key === 'coop-coep' ||
          key === 'sandbox-iframe' ||
          key === 'no-zoom' ||
          key === 'pixel-art' ||
          key === 'as-screenshots' ||
          key === 'single-html' ||
          key === 'clean-pockets' ||
          key === 'trim-height-lock' ||
          key === 'no-loop' ||
          key === 'no-prep' ||
          key === 'no-verify' ||
          key === 'loop-check' ||
          key === 'strict-joints' ||
          key === 'invert-y' ||
          key === 'help' ||
          next === undefined ||
          next.startsWith('--')
        ) {
          flags.set(key, true);
          i += 1;
        } else {
          recordFlag(key, next);
          i += 2;
        }
      }
    } else if (token === '-h') {
      flags.set('help', true);
      i += 1;
    } else if (token === '-v' && positionals.length === 0) {
      flags.set('version', true);
      i += 1;
    } else {
      positionals.push(token);
      i += 1;
    }
  }
  return { positionals, flags, multiFlags };
}

const STRICT_INT_RE = /^-?\d+$/;
const STRICT_FLOAT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseIntFlag(flags, name, min, max) {
  if (!flags.has(name)) return undefined;
  const raw = String(requireFlag(flags, name)).trim();
  if (!STRICT_INT_RE.test(raw)) {
    throw new Pilot2DError(`--${name} must be an integer in [${min}, ${max}]`, 2, 'USAGE_ERROR');
  }
  const v = Number.parseInt(raw, 10);
  if (!Number.isInteger(v) || v < min || v > max) {
    throw new Pilot2DError(`--${name} must be an integer in [${min}, ${max}]`, 2, 'USAGE_ERROR');
  }
  return v;
}

function parseFloatFlag(flags, name, min, max) {
  if (!flags.has(name)) return undefined;
  const raw = String(requireFlag(flags, name)).trim();
  if (!STRICT_FLOAT_RE.test(raw)) {
    throw new Pilot2DError(`--${name} must be a number in [${min}, ${max}]`, 2, 'USAGE_ERROR');
  }
  const v = Number(raw);
  if (!Number.isFinite(v) || v < min || v > max) {
    throw new Pilot2DError(`--${name} must be a number in [${min}, ${max}]`, 2, 'USAGE_ERROR');
  }
  return v;
}

function requireFlag(flags, name) {
  const val = flags.get(name);
  if (typeof val !== 'string' || val.length === 0) {
    throw new Pilot2DError(`Missing required flag --${name}`, 2, 'USAGE_ERROR');
  }
  return val;
}

function emit(obj, asJson, humanFormatter) {
  if (asJson) {
    process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
  } else if (humanFormatter) {
    process.stdout.write(humanFormatter(obj) + '\n');
  } else {
    process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
  }
}

function loadAndValidate(kind, filePath) {
  const data = readJsonFileSafe(filePath);
  const validators = {
    'art-bible': validateArtBible,
    replay: validateReplay,
    gate: validateGate,
    telemetry: validateTelemetry,
  };
  const fn = validators[kind];
  if (!fn) {
    throw new Pilot2DError(
      `Unknown schema type "${kind}". Expected: art-bible, replay, gate, or telemetry`,
      2,
      'USAGE_ERROR',
    );
  }
  const result = fn(data);
  if (!result.ok) {
    const err = new Pilot2DError(
      `Schema validation failed for ${kind} (${result.errors.length} error(s))`,
      1,
      'VALIDATION_ERROR',
    );
    err.validationErrors = result.errors;
    throw err;
  }
  return data;
}

export async function runCli(argv) {
  const { positionals, flags, multiFlags } = parseArgs(argv);
  const asJson = Boolean(flags.get('json'));

  if (positionals.length === 0 && flags.get('version') === true && !flags.get('help')) {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    if (asJson) {
      process.stdout.write(JSON.stringify({ version: pkg.version }) + '\n');
    } else {
      process.stdout.write(`${pkg.version}\n`);
    }
    return 0;
  }

  if (flags.get('help') || positionals.length === 0) {
    if (positionals.length === 0 && !flags.get('help')) {
      process.stderr.write(HELP_TEXT);
      return 2;
    }
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  try {
    const [cmd, sub, arg3] = positionals;

    if (cmd === 'doctor') {
      const host = flags.has('host') ? requireFlag(flags, 'host') : null;
      const remoteGodotBin = flags.has('remote-godot-bin') ? requireFlag(flags, 'remote-godot-bin') : null;
      const busyProcs = flags.has('busy-procs') ? requireFlag(flags, 'busy-procs') : undefined;
      const allowBusy = Boolean(flags.get('allow-busy'));
      const dryRun = Boolean(flags.get('dry-run'));
      const report = runDoctor({ host, remoteGodotBin, busyProcs, allowBusy, dryRun });
      emit(report, asJson, (r) => {
        const lines = [
          `pilot2d doctor (${r.platform}/${r.arch}) — ${r.ok ? 'OK' : 'MISSING NODE >=20'}`,
          `  gui policy:   ${r.localGuiVerifyPolicy}`,
          `  node:         ${r.tools.node.version}`,
          `  ffmpeg:       ${r.tools.ffmpeg.found ? `ok (${r.tools.ffmpeg.filters.join(', ')} | ${r.tools.ffmpeg.encoders.join(', ')})` : 'not found'}`,
          `  ffprobe:      ${r.tools.ffprobe.found ? 'ok' : 'not found'}`,
          `  godot:        ${r.tools.godot.found ? r.tools.godot.version : 'not found'}`,
          `  uv:           ${r.tools.uv.found ? r.tools.uv.version : 'not found'}`,
          `  matting venv: ${r.tools.mattingVenv.installed ? (r.tools.mattingVenv.rembgReady ? 'ready' : 'installed (rembg missing)') : 'not installed'} (${r.tools.mattingVenv.location})`,
          ...(r.tools.fontTools
            ? [`  font tools:   ${r.tools.fontTools.installed ? (r.tools.fontTools.pyftsubsetReady ? `ready (${r.tools.fontTools.version ?? 'ok'})` : 'installed (pyftsubset missing)') : 'not installed'} (${r.tools.fontTools.location})`]
            : []),
          ...(r.tools.chrome
            ? [`  chrome:       ${r.tools.chrome.found ? r.tools.chrome.version : 'not found'}`]
            : []),
          ...(r.tools.earshot
            ? [`  earshot:      ${r.tools.earshot.installed ? `installed (${r.tools.earshot.binary})` : 'not installed'} (${r.tools.earshot.location})`]
            : []),
          ...(r.linuxVm
            ? [`  linux vm:     ${r.linuxVm.vmName} (${r.linuxVm.status})`]
            : []),
          ...(r.exportToolchain
            ? [
                `  export tmpl:  ${r.exportToolchain.templatesReady ? `ready (${r.exportToolchain.templatesVersion})` : `missing (${r.exportToolchain.templatesVersion})`} | xcode=${r.exportToolchain.xcode.ready ? r.exportToolchain.xcode.iosSdkVersion : 'no'} | jdk=${r.exportToolchain.java.ready ? r.exportToolchain.java.majorVersion : 'no'} | android=${r.exportToolchain.android.ready ? r.exportToolchain.android.buildToolsVersion : 'no'}`,
              ]
            : []),
        ];
        if (r.remoteGodot) {
          const rg = r.remoteGodot;
          if (rg.dryRun) {
            lines.push(`  remote (${rg.host}): dry-run (patterns: ${rg.checkedPatterns.join(', ')})`);
          } else {
            lines.push(
              `  remote (${rg.host}): godot=${rg.godotVersion ?? 'ok'} gpu=${rg.gpuName ?? 'n/a'} busy=${rg.gpuBusy?.busy ? rg.gpuBusy.activeProcesses.join(',') : 'idle'}`,
            );
          }
        }
        return lines.join('\n');
      });
      return report.ok ? 0 : 1;
    }

    if (cmd === 'setup') {
      if (!sub) {
        throw new Pilot2DError('Missing setup target: expected "matting" or "godot"', 2, 'USAGE_ERROR');
      }
      const res = runSetup(sub, {
        yes: Boolean(flags.get('yes')),
        dryRun: Boolean(flags.get('dry-run')),
      });
      emit(res, asJson, (r) => `${r.target}: ${r.message}${r.commands ? `\n  ${r.commands.join('\n  ')}` : ''}`);
      return 0;
    }

    if (cmd === 'validate') {
      if (!sub || !arg3) {
        throw new Pilot2DError(
          'Usage: pilot2d validate <art-bible|replay|gate|telemetry|art-gen-spec|art-gen-report|export-report|web-smoke-report|web-smoke-actions|web-perf-report|de-ai-rules|de-ai-report|font-subset-report|anim-report|anim-rig|anim-rig-report|anim-frame-data|sheet-ingest-report|motion-audit-report|level-collision|level-lint-report|shader-audit-report|audio-verify-report|audio-sfx-report|sim-fuzz-report|portrait-lock-report|aesthetic-audit-report|normal-map-report> <file> [--json]',
          2,
          'USAGE_ERROR',
        );
      }
      if (sub === 'web-smoke-actions' || sub === 'audio-sfx-report') {
        const resolved = assertNoSymlinkAncestors(arg3, sub);
        let stat;
        try {
          stat = fs.lstatSync(resolved);
        } catch (err) {
          throw new Pilot2DError(`Cannot access file "${arg3}": ${err.message}`, 2, 'ENOENT');
        }
        if (stat.isSymbolicLink()) {
          throw new Pilot2DError(
            `Path containment violation: refusing symlink for ${sub}`,
            2,
            'SYMLINK_ESCAPE',
          );
        }
      }
      const data = sub === 'normal-map-report' ? readJsonNoSymlinkSafe(arg3) : readJsonFileSafe(arg3);
      const validators = {
        'art-bible': validateArtBible,
        replay: validateReplay,
        gate: validateGate,
        telemetry: validateTelemetry,
        'art-gen-spec': validateArtGenSpec,
        'art-gen-report': validateArtGenReport,
        'export-report': validateExportReport,
        'web-smoke-report': validateWebSmokeReport,
        'web-smoke-actions': validateWebSmokeActions,
        'web-perf-report': validateWebPerfReport,
        'de-ai-rules': validateDeAiRules,
        'de-ai-report': validateDeAiReport,
        'font-subset-report': validateFontSubsetReport,
        'anim-report': validateAnimReport,
        'anim-rig': validateAnimRig,
        'anim-rig-report': validateAnimRigReport,
        'anim-frame-data': validateAnimFrameData,
        'sheet-ingest-report': validateSheetIngestReport,
        'motion-audit-report': validateMotionAuditReport,
        'level-collision': validateLevelCollision,
        'level-lint-report': validateLevelLintReport,
        'shader-audit-report': validateShaderAuditReport,
        'audio-verify-report': validateAudioVerifyReport,
        'audio-sfx-report': validateAudioSfxReport,
        'sim-fuzz-report': validateSimFuzzReport,
        'portrait-lock-report': validatePortraitLockReport,
        'aesthetic-audit-report': validateAestheticAuditReport,
        'normal-map-report': validateNormalMapReport,
      };
      const fn = validators[sub];
      if (!fn) {
        throw new Pilot2DError(
          `Unknown schema type "${sub}". Expected: ${Object.keys(validators).join(', ')}`,
          2,
          'USAGE_ERROR',
        );
      }
      const result = fn(data);
      const payload = { ok: result.ok, type: sub, file: path.basename(arg3), errors: result.errors };
      emit(payload, asJson, (p) =>
        p.ok
          ? `PASS ${p.type}: ${p.file}`
          : `FAIL ${p.type}: ${p.file}\n` + p.errors.map((e) => `  ${e.path}: ${e.message}`).join('\n'),
      );
      return result.ok ? 0 : 1;
    }

    if (cmd === 'lint' && sub === 'de-ai') {
      const projectDir = requireFlag(flags, 'project');
      const rulesPath = flags.has('rules') ? requireFlag(flags, 'rules') : null;
      const res = lintDeAi({ projectDir, rulesPath });
      emit(res.report, asJson, (r) => {
        if (r.ok) {
          return `PASS lint de-ai: ${r.filesScanned} file(s) scanned, 0 findings (rules=${r.rulesSource})`;
        }
        const lines = r.findings.map(
          (f) => `  - [${f.ruleId}] ${f.file}:${f.line} matched "${f.matched}" | ${f.snippet}`,
        );
        return `FAIL lint de-ai: ${r.findingsCount} finding(s) in ${r.filesScanned} file(s) (rules=${r.rulesSource})\n${lines.join('\n')}`;
      });
      return res.exitCode;
    }

    if (cmd === 'shader' && sub === 'audit') {
      const projectDir = flags.has('project') ? requireFlag(flags, 'project') : null;
      const inputPath = flags.has('input') ? requireFlag(flags, 'input') : null;
      const maxScreenTexturePasses = parseIntFlag(flags, 'max-screen-texture-passes', 0, 1000) ?? 1;
      const maxTextureTaps = parseIntFlag(flags, 'max-texture-taps', 0, 10000) ?? 16;
      const outPath = flags.has('out') ? requireFlag(flags, 'out') : null;
      const res = runShaderAudit({
        projectDir,
        inputPath,
        maxScreenTexturePasses,
        maxTextureTaps,
        outPath,
      });
      emit(res.report, asJson, (r) => {
        const base = `${r.ok ? 'PASS' : 'FAIL'} shader audit: ${r.summary.filesAudited} file(s), screenPasses=${r.summary.screenTexturePasses}/${r.limits.maxScreenTexturePasses}, maxTaps=${r.summary.maxShaderTextureTaps}/${r.limits.maxTextureTaps}, errors=${r.summary.errorCount}, warnings=${r.summary.warningCount}`;
        if (r.ok) return base;
        return `${base}\n` + r.findings.map((f) => `  - [${f.code}] ${f.file}:${f.line}:${f.col} ${f.message}`).join('\n');
      });
      return res.exitCode;
    }

    if (cmd === 'level' && sub === 'lint') {
      const inputPath = flags.has('input') ? requireFlag(flags, 'input') : null;
      const fromTscnPath = flags.has('from-tscn') ? requireFlag(flags, 'from-tscn') : null;
      const outPath = flags.has('out') ? requireFlag(flags, 'out') : null;
      const emitJsonPath = flags.has('emit-json') ? requireFlag(flags, 'emit-json') : null;
      const res = runLevelLint({ inputPath, fromTscnPath, outPath, emitJsonPath });
      emit(res.report, asJson, (r) => {
        const goalsSummary = r.goalStatus.map((g) => `${g.id}=${g.status}`).join(', ');
        if (r.ok) {
          return `PASS level lint: ${r.inputFile} (${r.grid.cols}x${r.grid.rows}, goals=[${goalsSummary}])`;
        }
        const lines = r.findings.map(
          (f) => `  - [${f.code}] ${f.message}`,
        );
        return `FAIL level lint: ${r.inputFile} (${r.counts.errors} error(s), goals=[${goalsSummary}])\n${lines.join('\n')}`;
      });
      return res.exitCode;
    }

    if (cmd === 'anim' && sub === 'build') {
      const rigPath = requireFlag(flags, 'rig');
      const outDir = requireFlag(flags, 'out');
      const maxJitterPx = parseFloatFlag(flags, 'max-jitter-px', 0, 4096) ?? 12;
      const maxHeightVariance = parseFloatFlag(flags, 'max-height-var', 0, 10) ?? 0.35;

      const res = buildAnimRig({
        rigPath,
        outDir,
        maxJitterPx,
        maxHeightVariance,
      });
      emit(res.report, asJson, (r) => {
        const base = `${r.ok ? 'PASS' : 'FAIL'} anim build: ${r.name} (${r.clips.length} clip(s), tres=${r.tresFile}, frameData=${r.frameDataFile})`;
        if (r.ok) return base;
        return `${base}\n` + r.errors.map((e) => `  - [${e.code}] ${e.message}`).join('\n');
      });
      return res.exitCode;
    }

    if (cmd === 'anim' && sub === 'smear') {
      const fromPath = requireFlag(flags, 'from');
      const toPath = requireFlag(flags, 'to');
      const outDir = requireFlag(flags, 'out');
      const direction = flags.has('direction') ? requireFlag(flags, 'direction') : 'auto';
      const streakPx = parseIntFlag(flags, 'streak-px', 4, 64) ?? 18;
      const trailAlpha = parseFloatFlag(flags, 'trail-alpha', 0.1, 0.95) ?? 0.55;
      const arcTint = flags.has('arc-tint') ? requireFlag(flags, 'arc-tint') : '#FFF3D6';
      const emitInbetween = Boolean(flags.get('emit-inbetween'));
      const emitHitFlash = Boolean(flags.get('emit-hit-flash'));

      const res = buildSmearArtifacts({
        fromPath,
        toPath,
        outDir,
        direction,
        streakPx,
        trailAlpha,
        arcTint,
        emitInbetween,
        emitHitFlash,
      });
      emit(res.report, asJson, (r) =>
        `PASS anim smear: ${Object.values(r.outputs).join(', ')} (dir=${r.direction}, vec=${r.vector.dx},${r.vector.dy}, size=${r.size[0]}x${r.size[1]})`,
      );
      return res.exitCode;
    }

    if (cmd === 'anim' && sub === 'sheet-ingest') {
      const inPath = requireFlag(flags, 'in');
      const grid = requireFlag(flags, 'grid');
      const outDir = requireFlag(flags, 'out');
      const mode = flags.has('mode') ? requireFlag(flags, 'mode') : 'frames';
      const partNames = flags.has('part-names') ? requireFlag(flags, 'part-names') : undefined;
      const keyColor = flags.has('key-color') ? requireFlag(flags, 'key-color') : 'auto';
      const matte = flags.has('matte') ? requireFlag(flags, 'matte') : 'flood';
      const tolerance = parseFloatFlag(flags, 'tolerance', 0, 255) ?? 24;
      const feather = parseFloatFlag(flags, 'feather', 0, 120) ?? 18;
      const cleanPockets = Boolean(flags.get('clean-pockets'));
      const fps = parseFloatFlag(flags, 'fps', 0.01, 240) ?? 10;
      const name = flags.has('name') ? requireFlag(flags, 'name') : undefined;
      const anchor = flags.has('anchor') ? requireFlag(flags, 'anchor') : 'bottom-center';
      const trimHeightLock = Boolean(flags.get('trim-height-lock'));
      const sliceFrames = flags.has('slice-frames') ? requireFlag(flags, 'slice-frames') : undefined;
      const loop = !flags.get('no-loop');
      const treadmillSpeed = parseFloatFlag(flags, 'treadmill-speed', 0, 2000) ?? 120;
      const strictJoints = Boolean(flags.get('strict-joints'));
      const facing = flags.has('facing') ? requireFlag(flags, 'facing') : 'left';

      const res = ingestSpriteSheet({
        inPath,
        grid,
        outDir,
        mode,
        partNames,
        keyColor,
        matte,
        tolerance,
        feather,
        cleanPockets,
        fps,
        name,
        anchor,
        trimHeightLock,
        sliceFrames,
        loop,
        treadmillSpeed,
        strictJoints,
        facing,
      });
      emit(res.report, asJson, (r) => {
        if (r.mode === 'parts') {
          const jp = r.jointPreview;
          const base = `${r.ok ? 'PASS' : 'FAIL'} anim sheet-ingest (parts): ${r.parts.length} part(s), contactSheet=${r.artifacts.partsContactSheet}, rigPreview=${r.artifacts.partsRigPreview ?? 'n/a'}, joints=${jp ? `${jp.overlappingJoints}/${jp.jointsChecked} overlap, gaps=${jp.gapCount}` : 'n/a'}, maxHalo=${r.maxHaloPct}%, pockets=${r.cleanedPocketCount}`;
          if (!jp || jp.gapWarnings.length === 0) return base;
          return `${base}\n` + jp.gapWarnings.map((w) => `  - ${w}`).join('\n');
        }
        return `PASS anim sheet-ingest: ${r.name} (${r.frameCount} frames, cell=${r.cellSize[0]}x${r.cellSize[1]}, footDrift=${r.footYDriftPx}px, scaleJitter=${r.scaleJitterPct}%, maxHalo=${r.maxHaloPct}%, backend=${r.decodeBackend})`;
      });
      return res.exitCode;
    }

    if (cmd === 'anim' && sub === 'audit-motion') {
      const framesDir = requireFlag(flags, 'frames-dir');
      const actorBoxesPath = requireFlag(flags, 'actor-boxes');
      const outDir = requireFlag(flags, 'out');
      const minDisplacementPx = parseFloatFlag(flags, 'min-displacement-px', 0, 10000) ?? 24;
      const minInternalDiffPct = parseFloatFlag(flags, 'min-internal-diff-pct', 0, 100) ?? 2.5;
      const fps = parseFloatFlag(flags, 'fps', 0.01, 240) ?? 10;

      const res = runMotionAudit({
        framesDir,
        actorBoxesPath,
        outDir,
        minDisplacementPx,
        minInternalDiffPct,
        fps,
      });
      emit(res.report, asJson, (r) => {
        const base = `${r.ok ? 'PASS' : 'FAIL'} anim audit-motion: ${r.frameCount} frames, actors=${r.actors.length}, findings=${r.findings.length}, filmstrip=${r.artifacts.filmstrip}`;
        if (r.ok) return base;
        return `${base}\n` + r.findings.map((f) => `  - [${f.code}] ${f.actor}: ${f.message}`).join('\n');
      });
      return res.exitCode;
    }

    if (cmd === 'anim') {
      const inputPath = requireFlag(flags, 'input');
      const outDir = requireFlag(flags, 'out');
      const cols = parseIntFlag(flags, 'cols', 1, 64);
      const rows = parseIntFlag(flags, 'rows', 1, 64);
      const name = flags.has('name') ? requireFlag(flags, 'name') : undefined;
      const animName = flags.has('anim-name') ? requireFlag(flags, 'anim-name') : 'default';
      const fps = parseFloatFlag(flags, 'fps', 0.01, 240) ?? 12;
      let loop = true;
      if (flags.has('loop')) {
        const rawLoop = String(flags.get('loop')).toLowerCase();
        if (rawLoop === 'true' || rawLoop === '1') loop = true;
        else if (rawLoop === 'false' || rawLoop === '0') loop = false;
        else throw new Pilot2DError('--loop must be "true" or "false"', 2, 'USAGE_ERROR');
      }
      const matte = flags.has('matte') ? requireFlag(flags, 'matte') : 'none';
      const matteColor = flags.has('matte-color') ? requireFlag(flags, 'matte-color') : undefined;
      const tolerance = parseFloatFlag(flags, 'tolerance', 0, 255) ?? 30;
      const pivot = flags.has('pivot') ? requireFlag(flags, 'pivot') : 'bottom-center';
      const alignMode = flags.has('align-mode') ? requireFlag(flags, 'align-mode') : 'tight-bbox';
      const padding = parseIntFlag(flags, 'padding', 0, 256) ?? 2;
      const resRoot = flags.has('res-root') ? requireFlag(flags, 'res-root') : 'res://assets/sprites';
      const emitFrames = Boolean(flags.get('emit-frames'));
      const maxDriftX = parseFloatFlag(flags, 'max-drift-x', 0, 10) ?? 0.35;
      const maxDriftY = parseFloatFlag(flags, 'max-drift-y', 0, 10) ?? 0.25;

      const res = buildSpriteAnimation({
        inputPath,
        outDir,
        cols,
        rows,
        name,
        animName,
        fps,
        loop,
        matte,
        matteColor,
        tolerance,
        pivot,
        alignMode,
        padding,
        resRoot,
        emitFrames,
        maxDriftX,
        maxDriftY,
      });
      emit(res.report, asJson, (r) => {
        const base = `${r.ok ? 'PASS' : 'FAIL'} anim: ${r.sheetFile} (${r.frameCount} frames, cell=${r.cellSize[0]}x${r.cellSize[1]}, sheet=${r.sheetSize[0]}x${r.sheetSize[1]}, pivot=${r.pivot}, align=${r.alignMode ?? 'tight-bbox'}, matte=${r.matte.mode}, drift=${r.metrics.maxCentroidDriftX}/${r.metrics.maxCentroidDriftY})`;
        if (r.ok) return base;
        return `${base}\n` + r.errors.map((e) => `  - [${e.code}] ${e.message}`).join('\n');
      });
      return res.exitCode;
    }

    if (cmd === 'font') {
      if (sub === 'setup') {
        const dryRun = Boolean(flags.get('dry-run'));
        const res = setupFontToolsVenv({ dryRun });
        emit(res, asJson, (r) =>
          r.dryRun
            ? `DRY-RUN font setup: ${r.location}\n  ${r.commands.join('\n  ')}`
            : `OK font setup: fonttools ${r.fontToolsVersion} ready in ${r.location}`,
        );
        return 0;
      }
      if (sub === 'subset') {
        const projectDir = requireFlag(flags, 'project');
        const fontPath = requireFlag(flags, 'font');
        const symbolsFontPath = flags.has('symbols-font') ? requireFlag(flags, 'symbols-font') : null;
        const licenseFile = flags.has('license-file') ? requireFlag(flags, 'license-file') : null;
        const symbolsLicenseFile = flags.has('symbols-license-file')
          ? requireFlag(flags, 'symbols-license-file')
          : null;
        const dryRun = Boolean(flags.get('dry-run'));
        const outDir = flags.has('out') ? requireFlag(flags, 'out') : (dryRun ? null : requireFlag(flags, 'out'));
        const scanRaw = flags.has('scan') ? requireFlag(flags, 'scan') : null;
        const scanGlobs = scanRaw
          ? scanRaw.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
        const includeAscii = flags.get('no-include-ascii') ? false : true;
        const extraChars = typeof flags.get('extra-chars') === 'string' ? flags.get('extra-chars') : '';
        const allowUnverifiedLicense = Boolean(flags.get('allow-unverified-license'));

        const res = runFontSubset({
          projectDir,
          fontPath,
          symbolsFontPath,
          licenseFile,
          symbolsLicenseFile,
          outDir,
          ...(scanGlobs && scanGlobs.length > 0 ? { scanGlobs } : {}),
          includeAscii,
          extraChars,
          allowUnverifiedLicense,
          dryRun,
        });
        emit(res.report, asJson, (r) => {
          if (r.dryRun) {
            return `DRY-RUN font subset: ${r.primaryFont.sourceName} -> ${r.codepoints.totalUnique} codepoint(s), primary=${r.coverage.coveredByPrimary}, symbols=${r.coverage.coveredBySymbols}, missing=${r.coverage.missingCount}`;
          }
          const sizeInfo = r.primaryFont.outputBytes !== null
            ? ` (${r.primaryFont.inputBytes} -> ${r.primaryFont.outputBytes} bytes, -${r.primaryFont.reductionPct}%)`
            : '';
          return `${r.ok ? 'PASS' : 'FAIL'} font subset: ${r.primaryFont.outputFile}${sizeInfo} | covered=${r.coverage.coveredTotal}/${r.coverage.required} | missing=${r.coverage.missingCount} | licenses=${r.licensesCopied.join(',') || 'none'}`;
        });
        return res.exitCode;
      }
      throw new Pilot2DError(
        'Usage: pilot2d font <setup|subset> ... (run "pilot2d --help" for details)',
        2,
        'USAGE_ERROR',
      );
    }

    if (cmd === 'asset' && sub === 'gen') {
      const specPath = typeof flags.get('spec') === 'string' ? flags.get('spec') : arg3;
      if (!specPath) {
        throw new Pilot2DError(
          'Usage: pilot2d asset gen --spec <art-gen-spec.json> [--out <dir>] [--backend mock|comfyui-local|comfyui-remote] [--dry-run] [--json]',
          2,
          'USAGE_ERROR',
        );
      }
      const dryRun = Boolean(flags.get('dry-run'));
      const outDir = typeof flags.get('out') === 'string' ? flags.get('out') : undefined;
      if (!dryRun && !outDir) {
        throw new Pilot2DError('Missing required flag --out <dir>', 2, 'USAGE_ERROR');
      }
      const backend = typeof flags.get('backend') === 'string' ? flags.get('backend') : 'mock';
      const endpoint = typeof flags.get('endpoint') === 'string' ? flags.get('endpoint') : 'http://127.0.0.1:8188';
      const host = typeof flags.get('host') === 'string' ? flags.get('host') : undefined;
      const port = flags.get('port') !== undefined ? Number.parseInt(String(flags.get('port')), 10) : 8188;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Pilot2DError('--port must be an integer in [1, 65535]', 2, 'USAGE_ERROR');
      }
      const comfyDir = typeof flags.get('comfy-dir') === 'string' ? flags.get('comfy-dir') : undefined;
      const busyProcs = typeof flags.get('busy-procs') === 'string' ? flags.get('busy-procs') : undefined;

      let seed;
      if (flags.get('seed') !== undefined) {
        const rawSeed = String(flags.get('seed')).trim();
        if (!/^\d+$/.test(rawSeed)) {
          throw new Pilot2DError('--seed must be an integer in [0, 4294967295]', 2, 'USAGE_ERROR');
        }
        seed = Number.parseInt(rawSeed, 10);
      }
      let candidates;
      if (flags.get('candidates') !== undefined) {
        const rawCand = String(flags.get('candidates')).trim();
        if (!/^\d+$/.test(rawCand)) {
          throw new Pilot2DError('--candidates must be an integer in [1, 4]', 2, 'USAGE_ERROR');
        }
        candidates = Number.parseInt(rawCand, 10);
      }
      let select = 0;
      if (flags.get('select') !== undefined) {
        const rawSel = String(flags.get('select')).trim();
        if (!/^\d+$/.test(rawSel)) {
          throw new Pilot2DError('--select must be an integer in [0, 3]', 2, 'USAGE_ERROR');
        }
        select = Number.parseInt(rawSel, 10);
      }
      let inpaintStrategy;
      if (flags.has('inpaint-strategy')) {
        const rawStrategy = flags.get('inpaint-strategy');
        if (typeof rawStrategy !== 'string' || !ALLOWED_INPAINT_STRATEGIES.includes(rawStrategy)) {
          throw new Pilot2DError(
            `Invalid --inpaint-strategy "${rawStrategy}". Expected: ${ALLOWED_INPAINT_STRATEGIES.join(' or ')}`,
            2,
            'USAGE_ERROR',
          );
        }
        inpaintStrategy = rawStrategy;
      }

      const timeoutMs =
        flags.get('timeout-ms') !== undefined
          ? Number.parseInt(String(flags.get('timeout-ms')), 10)
          : 300_000;
      if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 600_000) {
        throw new Pilot2DError('--timeout-ms must be an integer in [100, 600000]', 2, 'USAGE_ERROR');
      }

      const result = await runArtGen({
        specPath,
        outDir,
        backend,
        endpoint,
        host,
        port,
        comfyDir,
        busyProcs,
        seed,
        candidates,
        select,
        inpaintStrategy,
        workflowOverride: typeof flags.get('workflow-override') === 'string' ? flags.get('workflow-override') : undefined,
        timeoutMs,
        prep: Boolean(flags.get('prep')),
        artBiblePath: typeof flags.get('art-bible') === 'string' ? flags.get('art-bible') : undefined,
        matte: typeof flags.get('matte') === 'string' ? flags.get('matte') : undefined,
        keyColor: typeof flags.get('key-color') === 'string' ? flags.get('key-color') : undefined,
        normalY: typeof flags.get('normal-y') === 'string' ? flags.get('normal-y') : undefined,
        godotTres: Boolean(flags.get('godot-tres')),
        resRoot: typeof flags.get('res-root') === 'string' ? flags.get('res-root') : undefined,
        dither: Boolean(flags.get('dither')),
        dryRun,
      });

      if (dryRun) {
        emit(
          result,
          asJson,
          (r) => `DRY-RUN asset gen: ${r.assetId} (${r.mode}, backend=${r.backend}, candidates=${r.candidateCount}, seed=${r.seed})`,
        );
        return 0;
      }

      emit(
        result,
        asJson,
        (r) =>
          `${r.ok ? 'PASS' : 'FAIL'} asset gen: ${r.report.assetId} (${r.report.mode}, backend=${r.report.backend}, n=${r.report.candidateCount}, sheet=${r.report.contactSheetFile})` +
          (r.report.pixelLockCheck ? ` | pixelLock maxDelta=${r.report.pixelLockCheck.maxUnmaskedDelta}` : ''),
      );
      return result.ok ? 0 : 1;
    }

    if (cmd === 'comfy') {
      if (sub !== 'status' && sub !== 'up' && sub !== 'down') {
        throw new Pilot2DError(
          'Usage: pilot2d comfy <status|up|down> --host <host> [--comfy-dir <winPath>] [--port 8188] [--busy-procs <csv>] [--dry-run] [--json]',
          2,
          'USAGE_ERROR',
        );
      }
      const host = requireFlag(flags, 'host');
      const port = flags.get('port') !== undefined ? Number.parseInt(String(flags.get('port')), 10) : 8188;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Pilot2DError('--port must be an integer in [1, 65535]', 2, 'USAGE_ERROR');
      }
      const comfyDir = typeof flags.get('comfy-dir') === 'string' ? flags.get('comfy-dir') : undefined;
      const busyProcs = typeof flags.get('busy-procs') === 'string' ? flags.get('busy-procs') : undefined;
      const dryRun = Boolean(flags.get('dry-run'));

      let res;
      if (sub === 'status') {
        res = remoteComfyStatus({ host, port, comfyDir, busyProcs, dryRun });
      } else if (sub === 'up') {
        res = remoteComfyUp({ host, port, comfyDir, busyProcs, dryRun });
      } else {
        res = remoteComfyDown({ host, port, comfyDir, dryRun });
      }
      emit(res, asJson, (r) => `${r.dryRun ? 'DRY-RUN' : 'OK'} comfy ${r.action}: host=${r.host} port=${r.port}`);
      return 0;
    }

    if (cmd === 'vm') {
      if (sub !== 'status' && sub !== 'setup' && sub !== 'up' && sub !== 'down') {
        throw new Pilot2DError(
          'Usage: pilot2d vm <status|setup|up|down> [--name pilot2d-verify] [--cpus 4] [--memory 4GiB] [--disk 12GiB] [--dry-run] [--json]',
          2,
          'USAGE_ERROR',
        );
      }
      const vmName = flags.has('name') ? validateVmName(requireFlag(flags, 'name')) : DEFAULT_VM_NAME;
      const cpus = flags.has('cpus') ? requireFlag(flags, 'cpus') : DEFAULT_VM_CPUS;
      const memory = flags.has('memory') ? requireFlag(flags, 'memory') : DEFAULT_VM_MEMORY;
      const disk = flags.has('disk') ? requireFlag(flags, 'disk') : DEFAULT_VM_DISK;
      const dryRun = Boolean(flags.get('dry-run'));

      let res;
      if (sub === 'status') {
        res = await vmStatus({ name: vmName, dryRun });
      } else if (sub === 'setup') {
        res = await vmSetup({ name: vmName, cpus, memory, disk, dryRun });
      } else if (sub === 'up') {
        res = vmUp({ name: vmName, dryRun });
      } else {
        res = vmDown({ name: vmName, dryRun });
      }
      emit(res, asJson, (r) =>
        `${r.dryRun ? 'DRY-RUN' : (r.ok ? 'OK' : 'WARN')} vm ${r.action}: name=${r.vmName}${r.status ? ` status=${r.status}` : ''}${r.godotVersion ? ` godot=${r.godotVersion}` : ''}${typeof r.cjkFontReady === 'boolean' ? ` cjk=${r.cjkFontReady ? 'ready' : 'missing'}` : ''}`,
      );
      return sub === 'status' && !res.dryRun && !res.ok ? 1 : 0;
    }

    if (cmd === 'aesthetic' && sub === 'audit') {
      const projectDir = flags.has('project') ? requireFlag(flags, 'project') : null;
      const inputPath = flags.has('input') ? requireFlag(flags, 'input') : null;
      const screenshotsDir = flags.has('screenshots') ? requireFlag(flags, 'screenshots') : null;
      const propsDir = flags.has('props-dir') ? requireFlag(flags, 'props-dir') : null;
      const backgroundsDir = flags.has('backgrounds-dir') ? requireFlag(flags, 'backgrounds-dir') : null;
      const spritesDir = flags.has('sprites-dir') ? requireFlag(flags, 'sprites-dir') : null;
      const outDir = flags.has('out') ? requireFlag(flags, 'out') : null;
      const maxHaloPct = parseFloatFlag(flags, 'max-halo-pct', 0, 100) ?? 2.5;
      const maxSeamDelta = parseFloatFlag(flags, 'max-seam-delta', 0, 255) ?? 18;
      const maxTopVoidPct = parseFloatFlag(flags, 'max-top-void-pct', 0, 100) ?? 35;
      const pixelArt = Boolean(flags.get('pixel-art'));
      const asScreenshots = Boolean(flags.get('as-screenshots'));

      const res = runAestheticAudit({
        projectDir,
        inputPath,
        screenshotsDir,
        propsDir,
        backgroundsDir,
        spritesDir,
        outDir,
        maxHaloPct,
        maxSeamDelta,
        maxTopVoidPct,
        pixelArt,
        asScreenshots,
      });
      emit(res.report, asJson, (r) => {
        const base = `${r.ok ? 'PASS' : 'FAIL'} aesthetic audit: ${r.summary.filesScanned} file(s), sprites=${r.summary.spritesChecked}, bg=${r.summary.backgroundsChecked}, shots=${r.summary.screenshotsChecked}, errors=${r.summary.errorCount}${r.zoomSheetFile ? `, zoom=${r.zoomSheetFile}` : ''}`;
        if (r.ok) return base;
        return `${base}\n` + r.findings.map((f) => `  - [${f.code}] ${f.file}: ${f.message}`).join('\n');
      });
      return res.exitCode;
    }

    if (cmd === 'asset' && sub === 'normal-map') {
      const inputPath = requireFlag(flags, 'input');
      const outPath = requireFlag(flags, 'out');
      const volume = parseFloatFlag(flags, 'volume', 0, 2) ?? 0.65;
      const detail = parseFloatFlag(flags, 'detail', 0, 2) ?? 0.35;
      const strength = parseFloatFlag(flags, 'strength', 0.1, 8.0) ?? 2.2;
      const bevelPx = parseIntFlag(flags, 'bevel-px', 2, 128) ?? 24;
      const invertY = Boolean(flags.get('invert-y'));
      const suffix = flags.has('suffix') ? requireFlag(flags, 'suffix') : undefined;
      const reportPath = flags.has('report') ? requireFlag(flags, 'report') : null;

      const res = runAssetNormalMap({
        inputPath,
        outPath,
        volume,
        detail,
        strength,
        bevelPx,
        invertY,
        preserveAlpha: true,
        ...(suffix !== undefined ? { suffix } : {}),
        reportPath,
      });
      emit(res.report, asJson, (r) =>
        `${r.ok ? 'PASS' : 'FAIL'} asset normal-map (${r.mode}): ${r.totalFiles} file(s), minZ=${r.minZ}, unitNormal=${r.unitNormalPct}%, transparentNeutral=${r.transparentNeutralPct}%, convention=${r.params.convention}`,
      );
      return res.exitCode;
    }

    if (cmd === 'asset' && sub === 'portrait-lock') {
      const basePath = requireFlag(flags, 'base');
      const rawVariants = requireFlag(flags, 'variants');
      const variantPaths = rawVariants.split(',').map((s) => s.trim()).filter(Boolean);
      const outDir = requireFlag(flags, 'out');
      const mode = flags.has('mode') ? requireFlag(flags, 'mode') : 'patch';
      const canvas = flags.has('canvas') ? requireFlag(flags, 'canvas') : null;
      const eyeLineY = flags.has('eye-line-y') ? parseFloatFlag(flags, 'eye-line-y', 0.0001, 4096) : null;
      const faceRoi = flags.has('face-roi') ? requireFlag(flags, 'face-roi') : null;
      const feather = parseFloatFlag(flags, 'feather', 0, 120) ?? 4;
      const maxOutsideDeltaLimit = parseIntFlag(flags, 'max-outside-delta', 0, 255) ?? 0;
      const noZoom = Boolean(flags.get('no-zoom'));

      const res = runPortraitLock({
        basePath,
        variantPaths,
        outDir,
        mode,
        canvas,
        eyeLineY,
        faceRoi,
        feather,
        maxOutsideDeltaLimit,
        noZoom,
      });
      emit(res.report, asJson, (r) => {
        const base = `${r.ok ? 'PASS' : 'FAIL'} asset portrait-lock (${r.mode}): ${r.variants.length} variant(s), canvas=${r.canvas[0]}x${r.canvas[1]}, roi=[${r.faceRoi.join(',')}] (${r.faceRoiSource})${r.zoomSheetFile ? `, zoom=${r.zoomSheetFile}` : ''}`;
        if (r.ok) return base;
        return `${base}\n` + r.findings.map((f) => `  - [${f.code}] ${f.variant}: ${f.message}`).join('\n');
      });
      return res.exitCode;
    }

    if (cmd === 'asset' && sub === 'prep') {
      const inputPath = arg3;
      if (!inputPath) {
        throw new Pilot2DError(
          'Usage: pilot2d asset prep <input.png> --art-bible <file> --out <dir>',
          2,
          'USAGE_ERROR',
        );
      }
      const artBiblePath = requireFlag(flags, 'art-bible');
      const outDir = requireFlag(flags, 'out');
      const artBible = loadAndValidate('art-bible', artBiblePath);

      const matteMode = typeof flags.get('matte') === 'string' ? flags.get('matte') : 'chroma';
      const keyColor = flags.has('key-color') ? requireFlag(flags, 'key-color') : 'auto';
      const feather = parseFloatFlag(flags, 'feather', 0, 120) ?? 18;
      const tolerance = parseFloatFlag(flags, 'tolerance', 0, 255);
      const normalY =
        typeof flags.get('normal-y') === 'string'
          ? flags.get('normal-y')
          : artBible.normalMapDefaults.convention;
      const godotTres = Boolean(flags.get('godot-tres'));
      const resRoot = typeof flags.get('res-root') === 'string' ? flags.get('res-root') : 'res://assets/sprites';
      const dither = Boolean(flags.get('dither'));
      const cleanPockets = Boolean(flags.get('clean-pockets'));

      const payload = prepAsset({
        inputPath,
        artBible,
        outDir,
        matteMode,
        keyColor,
        tolerance,
        feather,
        normalY,
        godotTres,
        resRoot,
        dither,
        cleanPockets,
      });
      emit(payload, asJson, (p) => {
        const acc = p.palette.accents.map((a) => `${a.id}=${a.coveragePct}%`).join(', ');
        const pocketsInfo = p.matte.cleanedPocketCount ? ` pockets=${p.matte.cleanedPocketCount}(${p.matte.cleanedPocketPixels}px)` : '';
        return `PASS asset prep: ${p.outputs.diffuse} (${p.width}x${p.height}) | matte=${p.matte.mode} key=${p.matte.keyColorHex ?? p.matte.keyColor ?? 'n/a'} trans=${p.matte.transparentPct}% aa=${p.matte.semiTransparentEdgePixels ?? 'n/a'} halo=${p.matte.residualHaloPct ?? 'n/a'}% spill=${p.matte.residualSpillPct ?? 'n/a'}%${pocketsInfo} | accents=[${acc}] | normalNonFlat=${p.normal.nonFlatPct}%`;
      });
      return 0;
    }

    if (cmd === 'asset' && sub === 'atlas') {
      const inputDir = arg3;
      if (!inputDir) {
        throw new Pilot2DError(
          'Usage: pilot2d asset atlas <dir> --out <dir> [--extrude 2] [--format godot|generic]',
          2,
          'USAGE_ERROR',
        );
      }
      const outDir = requireFlag(flags, 'out');
      const extrude = flags.get('extrude') !== undefined ? Number.parseInt(String(flags.get('extrude')), 10) : 2;
      if (!Number.isFinite(extrude) || extrude < 0 || extrude > 16) {
        throw new Pilot2DError('--extrude must be an integer in [0, 16]', 2, 'USAGE_ERROR');
      }
      const format = typeof flags.get('format') === 'string' ? flags.get('format') : 'godot';
      if (format !== 'godot' && format !== 'generic') {
        throw new Pilot2DError('--format must be "godot" or "generic"', 2, 'USAGE_ERROR');
      }
      const resRoot = typeof flags.get('res-root') === 'string' ? flags.get('res-root') : 'res://assets/atlas';
      const manifest = buildPairedAtlas({ inputDir, outDir, extrude, format, resRoot });
      emit(
        { ok: true, ...manifest },
        asJson,
        (m) => `PASS asset atlas: ${m.width}x${m.height} frames=${m.frames.length} extrude=${m.extrude} occupancy=${(m.occupancy * 100).toFixed(1)}%`,
      );
      return 0;
    }

    if (cmd === 'audio' && sub === 'prep') {
      const inputPath = arg3;
      if (!inputPath) {
        throw new Pilot2DError(
          'Usage: pilot2d audio prep <input> --role <sfx|bgm|ambience> --out <dir>',
          2,
          'USAGE_ERROR',
        );
      }
      const role = requireFlag(flags, 'role');
      const outDir = requireFlag(flags, 'out');
      const targetLufs =
        flags.get('lufs') !== undefined ? Number.parseFloat(String(flags.get('lufs'))) : -16;
      const trimSilence = Boolean(flags.get('trim-silence'));
      const format = typeof flags.get('format') === 'string' ? flags.get('format') : null;

      const { entry } = prepAudioAsset({
        inputPath,
        role,
        outDir,
        targetLufs,
        trimSilence,
        format,
      });
      emit(
        { ok: true, manifest: 'audio-manifest.json', ...entry },
        asJson,
        (e) =>
          `PASS audio prep: ${e.outputFile} (${e.role}, ${e.codec}) | ${e.normalizationMode} | dur ${e.before.durationSec}s->${e.after.durationSec}s | mean ${e.before.meanVolumeDb}dB->${e.after.meanVolumeDb}dB | max ${e.before.maxVolumeDb}dB->${e.after.maxVolumeDb}dB`,
      );
      return 0;
    }

    if (cmd === 'audio' && sub === 'sfx') {
      const prompt = requireFlag(flags, 'prompt');
      const outPath = requireFlag(flags, 'out');
      const count = parseIntFlag(flags, 'count', 1, 5) ?? 1;
      const noPrep = Boolean(flags.get('no-prep'));
      const noVerify = Boolean(flags.get('no-verify'));
      const earshotBin = flags.has('earshot-bin') ? requireFlag(flags, 'earshot-bin') : null;
      const dryRun = Boolean(flags.get('dry-run'));

      const res = runAudioSfx({
        prompt,
        outPath,
        count,
        noPrep,
        noVerify,
        earshotBin,
        dryRun,
      });
      emit(res.report, asJson, (r) => {
        if (r.dryRun) {
          return `DRY-RUN audio sfx: outputs=[${r.outputFiles.join(', ')}] prep=${r.prepEnabled} verify=${r.verifyEnabled} earshot=${r.earshot.installed ? r.earshot.binary : 'missing'}`;
        }
        const base = `${r.ok ? 'PASS' : 'FAIL'} audio sfx: generated=${r.summary.generatedCount} prepared=${r.summary.preparedCount} verified=${r.summary.verifiedPassed}/${r.summary.verifiedPassed + r.summary.verifiedFailed}`;
        if (r.ok) return base;
        return `${base}\n` + r.findings.map((f) => `  - [${f.code}] ${f.file}: ${f.message}`).join('\n');
      });
      return res.exitCode;
    }

    if (cmd === 'audio' && sub === 'verify') {
      const inputPath = requireFlag(flags, 'input');
      const outPath = flags.has('out') ? requireFlag(flags, 'out') : null;
      const minLufs = parseFloatFlag(flags, 'min-lufs', -120, 0) ?? -36;
      const maxLufs = parseFloatFlag(flags, 'max-lufs', -120, 12) ?? -6;
      const maxTruePeak = parseFloatFlag(flags, 'max-true-peak', -120, 12) ?? -1.0;
      const minSnrDb = parseFloatFlag(flags, 'min-snr-db', -120, 120) ?? 6;
      const signalBandHz = flags.has('signal-band')
        ? parseFrequencyBand(requireFlag(flags, 'signal-band'), '--signal-band')
        : [80, 4000];
      const noiseBandHz = flags.has('noise-band')
        ? parseFrequencyBand(requireFlag(flags, 'noise-band'), '--noise-band')
        : [6000, 18000];
      const maxClipRatio = parseFloatFlag(flags, 'max-clip-ratio', 0, 1) ?? 0.005;
      const maxDcOffset = parseFloatFlag(flags, 'max-dc-offset', 0, 1) ?? 0.02;
      const loopCheck = Boolean(flags.get('loop-check'));
      const maxLoopClickDb = parseFloatFlag(flags, 'max-loop-click-db', -90, 0) ?? -50;

      const res = runAudioVerify({
        inputPath,
        outPath,
        minLufs,
        maxLufs,
        maxTruePeak,
        minSnrDb,
        signalBandHz,
        noiseBandHz,
        maxClipRatio,
        maxDcOffset,
        loopCheck,
        maxLoopClickDb,
      });
      emit(res.report, asJson, (r) => {
        const base = `${r.ok ? 'PASS' : 'FAIL'} audio verify: ${r.summary.filesPassed}/${r.summary.filesChecked} passed, errors=${r.summary.errorCount}`;
        if (r.ok) return base;
        return `${base}\n` + r.findings.map((f) => `  - [${f.code}] ${f.file}: ${f.message}`).join('\n');
      });
      return res.exitCode;
    }

    if (cmd === 'sim-fuzz') {
      const projectDir = requireFlag(flags, 'project');
      const scriptResPath = requireFlag(flags, 'script');
      const runs = parseIntFlag(flags, 'runs', 1, 50000) ?? 500;
      const seedStart = parseIntFlag(flags, 'seed-start', 0, 2147483647) ?? 1;
      const concurrency = flags.has('concurrency') ? requireFlag(flags, 'concurrency') : 'auto';
      const maxSoftlocks = parseIntFlag(flags, 'max-softlocks', 0, 50000) ?? 0;
      const maxRuntimeErrors = parseIntFlag(flags, 'max-runtime-errors', 0, 100000) ?? 0;
      const requireOutcomes = multiFlags.get('require-outcome') ?? [];
      const timeoutMs = parseIntFlag(flags, 'timeout-ms', 1000, 600000) ?? 60000;
      const outPath = flags.has('out') ? requireFlag(flags, 'out') : null;
      const godotBin = flags.has('godot-bin') ? requireFlag(flags, 'godot-bin') : null;
      const dryRun = Boolean(flags.get('dry-run'));

      const res = await runSimFuzz({
        projectDir,
        scriptResPath,
        runs,
        seedStart,
        concurrency,
        maxSoftlocks,
        maxRuntimeErrors,
        requireOutcomes,
        timeoutMs,
        outPath,
        godotBin,
        dryRun,
      });
      if (dryRun) {
        emit(res, asJson, (r) =>
          `DRY-RUN sim-fuzz (${r.projectName}): script=${r.script} runs=${r.runsRequested} shards=${r.shardCount} concurrency=${r.concurrency}`,
        );
        return 0;
      }
      emit(res.report, asJson, (r) => {
        const base = `${r.ok ? 'PASS' : 'FAIL'} sim-fuzz (${r.projectName}): ${r.runsCompleted}/${r.runsRequested} runs, softlocks=${r.summary.softlocks}, errors=${r.summary.runtimeErrors}, dur=${r.durationMs}ms`;
        if (r.ok) return base;
        return `${base}\n` + r.findings.map((f) => `  - [${f.code}] ${f.message}`).join('\n');
      });
      return res.exitCode;
    }

    if (cmd === 'perf') {
      const hasDir = flags.has('dir');
      const hasFile = flags.has('file');
      if (hasDir && hasFile) {
        throw new Pilot2DError(
          'Cannot combine --dir and --file. Pass either --dir <webDir> or --file <single.html>.',
          2,
          'CONFLICTING_FLAGS',
        );
      }
      if (!hasDir && !hasFile) {
        throw new Pilot2DError(
          'Missing required target: pass either --dir <webDir> or --file <single.html>.',
          2,
          'USAGE_ERROR',
        );
      }
      const webDir = hasDir ? requireFlag(flags, 'dir') : null;
      const htmlFile = hasFile ? requireFlag(flags, 'file') : null;
      const scriptPath = flags.has('script') ? requireFlag(flags, 'script') : null;
      const durationMs = parseIntFlag(flags, 'duration-ms', 100, 300000) ?? 6000;
      const warmupMs = parseIntFlag(flags, 'warmup-ms', 0, 120000) ?? 1500;
      const maxHeapSlopeMbPerMin = parseFloatFlag(flags, 'max-heap-slope-mb-per-min', 0, 100000) ?? 25;
      const maxP99FrameMs = parseFloatFlag(flags, 'max-p99-frame-ms', 0, 10000) ?? 25;
      const strictFps = Boolean(flags.get('strict-fps'));
      const metricBudgets = multiFlags.get('metric-budget') ?? [];
      const timeoutMs = parseIntFlag(flags, 'timeout-ms', 1000, 300000) ?? 45000;
      const outDir = flags.has('out') ? requireFlag(flags, 'out') : null;
      const chromeBin = flags.has('chrome-bin') ? requireFlag(flags, 'chrome-bin') : null;
      const dryRun = Boolean(flags.get('dry-run'));

      const res = await runWebPerf({
        webDir,
        htmlFile,
        scriptPath,
        durationMs,
        warmupMs,
        maxHeapSlopeMbPerMin,
        maxP99FrameMs,
        strictFps,
        metricBudgets,
        timeoutMs,
        outDir,
        chromeBin,
        dryRun,
      });
      emit(res, asJson, (r) => {
        if (r.dryRun) {
          return `DRY-RUN perf (${r.mode}, ${r.targetName}): chrome=${r.chromeFound ? r.chromeVersion : 'missing'} dur=${r.durationMs}ms warmup=${r.warmupMs}ms`;
        }
        const advTag = r.advisories?.length ? ` | SW-ADV ${r.advisories.length}` : '';
        const base = `${r.ok ? 'PASS' : 'FAIL'} perf (${r.mode}, ${r.targetName}): frames=${r.frames.frameCount} p99=${r.frames.p99FrameMs}ms fps=${r.frames.avgFps} heapSlope=${r.heap.heapSlopeMbPerMin}MB/min${advTag}`;
        if (r.ok) return base;
        return `${base}\n` + r.findings.map((f) => `  - [${f.code}] ${f.message}`).join('\n');
      });
      return res.dryRun ? 0 : res.exitCode;
    }

    if (cmd === 'evaluate') {
      const telemetryPath = sub;
      if (!telemetryPath) {
        throw new Pilot2DError(
          'Usage: pilot2d evaluate <telemetry.json> --gate <gate.json> [--art-bible <file>] [--replay <file>] [--frames-dir <dir>] [--json]',
          2,
          'USAGE_ERROR',
        );
      }
      const gatePath = requireFlag(flags, 'gate');
      const telemetry = loadAndValidate('telemetry', telemetryPath);
      const gate = loadAndValidate('gate', gatePath);
      const artBible = typeof flags.get('art-bible') === 'string'
        ? loadAndValidate('art-bible', flags.get('art-bible'))
        : null;
      const replay = typeof flags.get('replay') === 'string'
        ? loadAndValidate('replay', flags.get('replay'))
        : null;
      const framesDir = typeof flags.get('frames-dir') === 'string'
        ? flags.get('frames-dir')
        : null;

      const strictFps = Boolean(flags.get('strict-fps'));
      const result = evaluateRun({ telemetry, gate, artBible, replay, framesDir, strictFps });
      emit(result, asJson, (r) => {
        if (r.ok) {
          const advNote = r.advisories?.length ? ` (${r.advisories.length} software-renderer advisory)` : '';
          return `PASS gate "${r.gateName}" (${r.checkpoints.length} checkpoints)${advNote}`;
        }
        return `FAIL gate "${r.gateName}" (${r.failures.length} failure(s)):\n` + r.failures.map((f) => `  - ${f}`).join('\n');
      });
      return result.ok ? 0 : 1;
    }

    if (cmd === 'compose') {
      const telemetryPath = sub;
      if (!telemetryPath) {
        throw new Pilot2DError(
          'Usage: pilot2d compose <telemetry.json> --frames-dir <dir> --out-dir <dir> [--gate-result <file>] [--replay <file>] [--video] [--json]',
          2,
          'USAGE_ERROR',
        );
      }
      const framesDir = requireFlag(flags, 'frames-dir');
      const outDir = requireFlag(flags, 'out-dir');
      const telemetry = loadAndValidate('telemetry', telemetryPath);
      const gateResult = typeof flags.get('gate-result') === 'string'
        ? readJsonFileSafe(flags.get('gate-result'))
        : null;
      const replay = typeof flags.get('replay') === 'string'
        ? loadAndValidate('replay', flags.get('replay'))
        : null;
      const video = Boolean(flags.get('video'));

      const res = composeReport({ telemetry, framesDir, outDir, gateResult, replay, video });
      emit(
        { ok: true, outputs: res.outputs },
        asJson,
        (p) => `PASS compose: ${Object.values(p.outputs).join(', ')}`,
      );
      return 0;
    }

    if (cmd === 'init') {
      const targetDir = sub;
      if (!targetDir) {
        throw new Pilot2DError(
          'Usage: pilot2d init <dir> --template godot4-2d [--resolution 1920x1080] [--force] [--json]',
          2,
          'USAGE_ERROR',
        );
      }
      const template = typeof flags.get('template') === 'string' ? flags.get('template') : 'godot4-2d';
      const resolution = typeof flags.get('resolution') === 'string' ? flags.get('resolution') : '1920x1080';
      const force = Boolean(flags.get('force'));
      const res = scaffoldProject({ targetDir, template, resolution, force });
      emit(
        res,
        asJson,
        (r) => `PASS init: ${r.targetName} (${r.template}, ${r.resolution[0]}x${r.resolution[1]}, ${r.fileCount} files)`,
      );
      return 0;
    }

    if (cmd === 'templates') {
      if (sub !== 'status' && sub !== 'install') {
        throw new Pilot2DError(
          'Usage: pilot2d templates <status|install> [--godot-bin <path>] [--templates-url <httpsUrl>] [--force] [--dry-run] [--json]',
          2,
          'USAGE_ERROR',
        );
      }
      const godotBin = flags.has('godot-bin') ? requireFlag(flags, 'godot-bin') : null;
      const javaHome = flags.has('java-home') ? requireFlag(flags, 'java-home') : null;
      const androidSdk = flags.has('android-sdk') ? requireFlag(flags, 'android-sdk') : null;

      if (sub === 'status') {
        const res = probeExportToolchain({ godotBin, javaHome, androidSdk });
        emit(res, asJson, (r) => [
          `pilot2d templates status (${r.templatesVersion}) — ${r.templatesReady ? 'READY' : 'MISSING'}`,
          `  godot:    ${r.godotFound ? r.godotVersion : 'not found'}`,
          `  dir:      ${r.templatesDir} (${r.installedTemplateCount} file(s))`,
          `  xcode:    ${r.xcode.ready ? `${r.xcode.version} (iOS ${r.xcode.iosSdkVersion}, sim ${r.xcode.iosSimulatorSdkVersion})` : 'not ready'}`,
          `  java:     ${r.java.ready ? `JDK ${r.java.majorVersion} (${r.java.home})` : 'not ready'}`,
          `  android:  ${r.android.ready ? `build-tools ${r.android.buildToolsVersion} (${r.android.sdkRoot})` : 'not ready'}`,
          `  targets:  ${Object.entries(r.targetsReady).map(([k, v]) => `${k}=${v ? 'ok' : 'no'}`).join(' ')}`,
        ].join('\n'));
        return 0;
      }

      const templatesUrl = flags.has('templates-url') ? requireFlag(flags, 'templates-url') : undefined;
      const dryRun = Boolean(flags.get('dry-run'));
      const force = Boolean(flags.get('force'));
      const res = installExportTemplates({
        godotBin,
        ...(templatesUrl ? { templatesUrl } : {}),
        dryRun,
        force,
      });
      emit(res, asJson, (r) =>
        r.dryRun
          ? `DRY-RUN templates install (${r.templatesVersion}): ${r.templatesDir}\n  ${r.commands.join('\n  ')}`
          : r.alreadyInstalled
            ? `OK templates already installed (${r.templatesVersion}): ${r.templatesDir}`
            : `OK templates installed (${r.templatesVersion}): ${r.templatesDir} (${r.installedTemplateCount} file(s))`,
      );
      return res.ok ? 0 : 1;
    }

    if (cmd === 'export') {
      for (const forbidden of ['android-keystore-pass', 'android-key-pass', 'keystore-pass', 'key-pass', 'password']) {
        if (flags.has(forbidden)) {
          throw new Pilot2DError(
            `Forbidden CLI flag --${forbidden}: keystore passwords must ONLY be passed via PILOT2D_ANDROID_KEYSTORE_PASS / PILOT2D_ANDROID_KEY_PASS env vars.`,
            2,
            'SECRET_IN_ARGV',
          );
        }
      }
      const projectDir = requireFlag(flags, 'project');
      const targets = requireFlag(flags, 'targets');
      const outDir = flags.has('out') ? requireFlag(flags, 'out') : null;
      const mode = flags.has('mode') ? requireFlag(flags, 'mode') : 'release';
      const slug = flags.has('slug') ? requireFlag(flags, 'slug') : null;
      const appId = flags.has('app-id') ? requireFlag(flags, 'app-id') : null;
      const version = flags.has('version') ? requireFlag(flags, 'version') : '1.0.0';
      const webTheme = flags.has('web-theme') ? requireFlag(flags, 'web-theme') : 'default';
      const webShell = flags.has('web-shell') ? requireFlag(flags, 'web-shell') : null;
      let webMaxGzipMb;
      if (flags.has('web-max-gzip-mb')) {
        const rawBudget = String(requireFlag(flags, 'web-max-gzip-mb')).trim();
        if (!STRICT_FLOAT_RE.test(rawBudget)) {
          throw new Pilot2DError('--web-max-gzip-mb must be a positive number <= 1024', 2, 'INVALID_BUDGET');
        }
        const parsed = Number(rawBudget);
        if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1024) {
          throw new Pilot2DError('--web-max-gzip-mb must be a positive number <= 1024', 2, 'INVALID_BUDGET');
        }
        webMaxGzipMb = parsed;
      }
      const embedPck = Boolean(flags.get('embed-pck'));
      const appleTeamId = flags.has('apple-team-id') ? requireFlag(flags, 'apple-team-id') : '';
      const appleSignIdentity = flags.has('apple-sign-identity') ? requireFlag(flags, 'apple-sign-identity') : '-';
      const noIosSimBuild = Boolean(flags.get('no-ios-sim-build'));
      const androidFormat = flags.has('android-format') ? requireFlag(flags, 'android-format') : 'apk';
      const androidKeystore = flags.has('android-keystore') ? requireFlag(flags, 'android-keystore') : null;
      const androidKeyAlias = flags.has('android-key-alias') ? requireFlag(flags, 'android-key-alias') : null;
      let includeFilter;
      if (flags.has('include-filter')) {
        const raw = flags.get('include-filter');
        if (typeof raw !== 'string') {
          throw new Pilot2DError('Missing value for --include-filter', 2, 'USAGE_ERROR');
        }
        includeFilter = raw;
      }
      let excludeFilter;
      if (flags.has('exclude-filter')) {
        const raw = flags.get('exclude-filter');
        if (typeof raw !== 'string') {
          throw new Pilot2DError('Missing value for --exclude-filter', 2, 'USAGE_ERROR');
        }
        excludeFilter = raw;
      }
      const javaHome = flags.has('java-home') ? requireFlag(flags, 'java-home') : null;
      const androidSdk = flags.has('android-sdk') ? requireFlag(flags, 'android-sdk') : null;
      const godotBin = flags.has('godot-bin') ? requireFlag(flags, 'godot-bin') : null;
      const singleHtml = Boolean(flags.get('single-html'));
      const dryRun = Boolean(flags.get('dry-run'));

      const res = exportGodot4Project({
        projectDir,
        targets,
        outDir,
        mode,
        appId,
        version,
        embedPck,
        appleTeamId,
        appleSignIdentity,
        noIosSimBuild,
        androidFormat,
        androidKeystore,
        androidKeyAlias,
        ...(includeFilter !== undefined ? { includeFilter } : {}),
        ...(excludeFilter !== undefined ? { excludeFilter } : {}),
        javaHome,
        androidSdk,
        godotBin,
        slug,
        webTheme,
        webShell,
        ...(webMaxGzipMb !== undefined ? { webMaxGzipMb } : {}),
        singleHtml,
        dryRun,
      });

      emit(res, asJson, (r) => {
        if (r.dryRun) {
          return `DRY-RUN export (${r.projectSlug}, ${r.mode}): targets=${r.targets.join(',')} out=${r.outDir} templatesReady=${r.templatesReady}`;
        }
        const summary = r.targets.map((t) => `${t.target}=${t.status}${t.artifactPath ? `(${t.artifactPath})` : ''}`).join(' ');
        return `${r.ok ? 'PASS' : 'FAIL'} export (${r.projectSlug}): ${summary}`;
      });
      return res.dryRun ? 0 : res.exitCode;
    }

    if (cmd === 'web' && sub === 'smoke') {
      const hasDir = flags.has('dir');
      const hasFile = flags.has('file');
      if (hasDir && hasFile) {
        throw new Pilot2DError(
          'Cannot combine --dir and --file. Pass either --dir <webExportDir> or --file <single.html>.',
          2,
          'CONFLICTING_FLAGS',
        );
      }
      if (!hasDir && !hasFile) {
        throw new Pilot2DError(
          'Missing required flag: pass either --dir <webExportDir> or --file <single.html>.',
          2,
          'USAGE_ERROR',
        );
      }
      const webDir = hasDir ? requireFlag(flags, 'dir') : null;
      const htmlFile = hasFile ? requireFlag(flags, 'file') : null;
      const dryRun = Boolean(flags.get('dry-run'));
      const outDir = flags.has('out') ? requireFlag(flags, 'out') : (dryRun ? null : requireFlag(flags, 'out'));
      let timeoutMs;
      if (flags.has('timeout-ms')) {
        const raw = String(requireFlag(flags, 'timeout-ms')).trim();
        if (!/^\d+$/.test(raw)) {
          throw new Pilot2DError('--timeout-ms must be an integer in [1000, 180000]', 2, 'USAGE_ERROR');
        }
        timeoutMs = Number.parseInt(raw, 10);
      }
      let settleMs;
      if (flags.has('settle-ms')) {
        const raw = String(requireFlag(flags, 'settle-ms')).trim();
        if (!/^\d+$/.test(raw)) {
          throw new Pilot2DError('--settle-ms must be an integer in [0, 60000]', 2, 'USAGE_ERROR');
        }
        settleMs = Number.parseInt(raw, 10);
      }
      const coopCoep = Boolean(flags.get('coop-coep'));
      const sandboxIframe = Boolean(flags.get('sandbox-iframe'));
      const chromeBin = flags.has('chrome-bin') ? requireFlag(flags, 'chrome-bin') : null;
      const actionsFile = flags.has('actions') ? requireFlag(flags, 'actions') : null;
      let actionTimeoutMs;
      if (flags.has('action-timeout-ms')) {
        const raw = String(requireFlag(flags, 'action-timeout-ms')).trim();
        if (!/^\d+$/.test(raw)) {
          throw new Pilot2DError('--action-timeout-ms must be an integer in [500, 120000]', 2, 'USAGE_ERROR');
        }
        actionTimeoutMs = Number.parseInt(raw, 10);
      }

      const res = await runWebSmoke({
        webDir,
        htmlFile,
        outDir,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(settleMs !== undefined ? { settleMs } : {}),
        coopCoep,
        sandboxIframe,
        chromeBin,
        actionsFile,
        ...(actionTimeoutMs !== undefined ? { actionTimeoutMs } : {}),
        dryRun,
      });

      emit(res, asJson, (r) => {
        if (r.dryRun) {
          const actTag = r.actionsFileName ? ` actions=${r.actionsFileName}(${r.plannedActionSteps})` : '';
          return `DRY-RUN web smoke (${r.mode}, ${r.targetDirName}): chrome=${r.chromeFound ? r.chromeVersion : 'missing'} coopCoep=${r.coopCoep} sandboxIframe=${Boolean(r.sandboxIframe)}${actTag}`;
        }
        const actTag = r.actions
          ? ` actions=${r.actions.stepsExecuted}/${r.actions.stepsTotal}(${r.actions.passed ? 'PASS' : 'FAIL'})`
          : '';
        return `${r.ok ? 'PASS' : 'FAIL'} web smoke (${r.mode}${r.sandboxIframe ? '+sandbox-iframe' : ''}, ${r.targetDirName}): boot=${r.bootMs}ms canvas=${r.canvasFound} draw=${r.webglDrawCalls} overlayHidden=${r.loadingOverlayHidden} nonBlank=${r.nonBlank}${actTag} errors=(console:${r.consoleErrors.length},page:${r.pageErrors.length},webgl:${r.webglErrors.length},http:${r.httpErrors.length})`;
      });
      return res.dryRun ? 0 : res.exitCode;
    }

    if (cmd === 'verify') {
      const projectDir = requireFlag(flags, 'project');
      const scriptPath = requireFlag(flags, 'script');
      const gatePath = requireFlag(flags, 'gate');
      const driverName = typeof flags.get('driver') === 'string' ? flags.get('driver') : 'godot4';
      const outDir = typeof flags.get('out') === 'string' ? flags.get('out') : path.join(projectDir, '.pilot2d-out');
      const godotBin = typeof flags.get('godot-bin') === 'string' ? flags.get('godot-bin') : null;
      const timeoutMs =
        flags.get('timeout-ms') !== undefined
          ? Number.parseInt(String(flags.get('timeout-ms')), 10)
          : 60_000;
      if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000) {
        throw new Pilot2DError('--timeout-ms must be an integer in [1000, 600000]', 2, 'USAGE_ERROR');
      }
      let warmupFrames;
      if (flags.has('warmup-frames')) {
        const rawWarmup = flags.get('warmup-frames');
        if (typeof rawWarmup !== 'string' || !/^\d+$/.test(rawWarmup.trim())) {
          throw new Pilot2DError('--warmup-frames must be an integer in [0, 600]', 2, 'USAGE_ERROR');
        }
        warmupFrames = Number.parseInt(rawWarmup.trim(), 10);
        if (!Number.isInteger(warmupFrames) || warmupFrames < 0 || warmupFrames > 600) {
          throw new Pilot2DError('--warmup-frames must be an integer in [0, 600]', 2, 'USAGE_ERROR');
        }
      }

      const replay = loadAndValidate('replay', scriptPath);
      const gate = loadAndValidate('gate', gatePath);
      const artBible = typeof flags.get('art-bible') === 'string'
        ? loadAndValidate('art-bible', flags.get('art-bible'))
        : null;
      const video = Boolean(flags.get('video'));
      const preflightOnly = Boolean(flags.get('preflight-only'));
      const allowLocalGui = Boolean(flags.get('allow-local-gui'));
      const debugOverlay = Boolean(flags.get('debug-overlay'));
      const debugCollisions = Boolean(flags.get('debug-collisions'));
      const deAi = !flags.get('no-de-ai');
      const deAiRulesPath = flags.has('de-ai-rules') ? requireFlag(flags, 'de-ai-rules') : null;
      const allowBusy = Boolean(flags.get('allow-busy'));
      const dryRun = Boolean(flags.get('dry-run'));
      const backend = flags.has('backend')
        ? validateVerifyBackend(requireFlag(flags, 'backend'))
        : 'auto';
      const vmName = flags.has('vm-name')
        ? validateVmName(requireFlag(flags, 'vm-name'))
        : DEFAULT_VM_NAME;
      const vmRenderingDriver = flags.has('vm-rendering-driver')
        ? validateVmRenderingDriver(requireFlag(flags, 'vm-rendering-driver'))
        : 'auto';
      const vmAutoStop = Boolean(flags.get('vm-auto-stop'));
      const strictFps = Boolean(flags.get('strict-fps'));
      const host = flags.has('host') ? validateSshHost(requireFlag(flags, 'host')) : null;
      const remoteDir = flags.has('remote-dir')
        ? validateRemoteWindowsDir(requireFlag(flags, 'remote-dir'), '--remote-dir')
        : null;
      const remoteGodotBin = flags.has('remote-godot-bin')
        ? validateRemoteGodotBin(requireFlag(flags, 'remote-godot-bin'))
        : null;
      const remoteRenderingDriver = flags.has('remote-rendering-driver')
        ? validateRemoteRenderingDriver(requireFlag(flags, 'remote-rendering-driver'))
        : 'auto';
      const syncMode = flags.has('sync-mode')
        ? validateSyncMode(requireFlag(flags, 'sync-mode'))
        : 'delta';
      const busyProcs = flags.has('busy-procs') ? requireFlag(flags, 'busy-procs') : undefined;
      if (busyProcs !== undefined) {
        resolveRemoteVerifyBusyProcs(busyProcs);
      }

      if (host && preflightOnly) {
        throw new Pilot2DError(
          'Cannot combine --host and --preflight-only. Use --preflight-only for local headless syntax checks or --host for remote GPU verification.',
          2,
          'CONFLICTING_FLAGS',
        );
      }
      if (backend === 'linux-vm' && host) {
        throw new Pilot2DError(
          'Cannot combine --backend linux-vm and --host. Choose either local Linux VM (--backend linux-vm) or remote SSH Windows GPU (--host).',
          2,
          'CONFLICTING_FLAGS',
        );
      }
      if (backend === 'linux-vm' && preflightOnly) {
        throw new Pilot2DError(
          'Cannot combine --backend linux-vm and --preflight-only. Use --preflight-only for local headless syntax checks.',
          2,
          'CONFLICTING_FLAGS',
        );
      }
      if (backend === 'local' && host) {
        throw new Pilot2DError(
          'Cannot combine --backend local and --host.',
          2,
          'CONFLICTING_FLAGS',
        );
      }
      if (host && vmAutoStop) {
        throw new Pilot2DError(
          'Cannot combine --vm-auto-stop with --host.',
          2,
          'CONFLICTING_FLAGS',
        );
      }

      let result;
      if (backend === 'linux-vm') {
        if (driverName !== 'godot4') {
          throw new Pilot2DError(
            `Linux VM verification (--backend linux-vm) is only supported for driver "godot4" (got "${driverName}")`,
            2,
            'UNSUPPORTED_VM_DRIVER',
          );
        }
        result = await verifyGodot4LinuxVm({
          projectDir,
          replay,
          gate,
          artBible,
          outDir,
          vmName,
          vmRenderingDriver,
          syncMode,
          vmAutoStop,
          strictFps,
          debugOverlay,
          debugCollisions,
          timeoutMs,
          warmupFrames,
          video,
          dryRun,
          deAi,
          deAiRulesPath,
        });
      } else if (host) {
        if (driverName !== 'godot4') {
          throw new Pilot2DError(
            `Remote --host verification is only supported for driver "godot4" (got "${driverName}")`,
            2,
            'UNSUPPORTED_REMOTE_DRIVER',
          );
        }
        result = await verifyGodot4Remote({
          host,
          projectDir,
          replay,
          gate,
          artBible,
          outDir,
          remoteDir,
          remoteGodotBin,
          remoteRenderingDriver,
          syncMode,
          busyProcs,
          allowBusy,
          debugOverlay,
          debugCollisions,
          strictFps,
          timeoutMs,
          warmupFrames,
          video,
          dryRun,
          deAi,
          deAiRulesPath,
        });
      } else {
        const driver = getDriver(driverName);
        result = driver.verify({
          projectDir,
          replay,
          gate,
          artBible,
          outDir,
          timeoutMs,
          warmupFrames,
          video,
          godotBin,
          preflightOnly,
          allowLocalGui,
          debugOverlay,
          debugCollisions,
          strictFps,
          deAi,
          deAiRulesPath,
        });
      }

      emit(result, asJson, (r) => {
        if (r.phase === 'de-ai' && !r.ok) {
          const failList = (r.failures ?? []).map((f) => `  - ${f}`).join('\n');
          return `FAIL verify (${r.driver}, phase=de-ai):\n${failList}`;
        }
        if (r.dryRun) {
          if (r.mode === 'linux-vm-xvfb') {
            return `DRY-RUN verify (${r.driver}, vm=${r.vmName}, driver=${r.renderingDriver}, sync=${r.syncMode}): upload=${r.syncPlan.filesToUpload} delete=${r.syncPlan.filesToDelete} sessions=${r.sessionsPlanned} workDir=${r.workDir}`;
          }
          return `DRY-RUN verify (${r.driver}, host=${r.host}, sync=${r.syncMode}): upload=${r.syncPlan.filesToUpload} delete=${r.syncPlan.filesToDelete} sessions=${r.sessionsPlanned} remoteDir=${r.remoteDir}`;
        }
        if (r.mode === 'preflight-only') {
          if (r.ok) {
            return `PASS verify preflight-only (${r.driver}): ${r.preflight.checkedFiles} script(s) checked (${r.godotVersion})`;
          }
          const failList = (r.failures ?? []).map((f) => `  - ${f}`).join('\n');
          return `FAIL verify preflight-only (${r.driver}):\n${failList}`;
        }
        if (r.ok) {
          const modeTag = r.mode === 'remote-gpu'
            ? ` [remote:${r.remote?.hostAlias}]`
            : r.mode === 'linux-vm-xvfb'
              ? ` [linux-vm:${r.remote?.hostAlias}/${r.renderingDriver}]`
              : '';
          const advTag = r.advisories?.length ? ` | SW-ADV ${r.advisories.length}` : '';
          return `PASS verify (${r.driver}${modeTag}): ${r.telemetry.checkpoints.length} checkpoints | FPS ${r.telemetry.avgFps} (1% ${r.telemetry.onePercentLowFps}) | DRAW ${r.telemetry.maxDrawCalls} | ERR ${r.telemetry.runtimeErrors} | START ${r.telemetry.startupMs}ms${advTag}`;
        }
        const failList = (r.failures ?? []).map((f) => `  - ${f}`).join('\n');
        return `FAIL verify (${r.driver}, phase=${r.phase}):\n${failList}`;
      });
      return result.exitCode;
    }

    throw new Pilot2DError(`Unknown command "${positionals.join(' ')}". Run "pilot2d --help" for usage.`, 2, 'USAGE_ERROR');
  } catch (err) {
    const exitCode = err instanceof Pilot2DError ? err.exitCode : 2;
    const payload = {
      ok: false,
      error: {
        code: err instanceof Pilot2DError ? err.code : 'RUNTIME_ERROR',
        message: err?.message ?? String(err),
      },
      ...(err?.validationErrors ? { errors: err.validationErrors } : {}),
    };
    if (asJson) {
      process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    } else {
      process.stderr.write(`ERROR: ${payload.error.message}\n`);
      if (payload.errors) {
        for (const e of payload.errors) {
          process.stderr.write(`  ${e.path}: ${e.message}\n`);
        }
      }
    }
    return exitCode;
  }
}
