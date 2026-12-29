import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  assertNoNullByte,
  ensureDir,
  parseSafeJson,
  Pilot2DError,
  resolveContainedPath,
  runExecFile,
  writeFileContained,
} from '../security/safe-io.mjs';
import { evaluateRun } from '../gate/evaluate.mjs';
import { composeReport } from '../visual/contact-sheet.mjs';
import { lintDeAi } from '../lint/de-ai.mjs';
import {
  buildOverrideCfgContent,
  buildPreflightGdScript,
  classifyGodotStderrErrors,
  mergeSessionTelemetry,
  parsePreflightDiagnostics,
  partitionReplaySessions,
  resolveWarmupFrames,
} from './godot4-common.mjs';
import {
  assertSafeOutputDir,
  buildTarBuffer,
  computeDeltaSyncPlan,
  DEFAULT_EXCLUDED_SEGMENTS,
  isAssetAffectingPath,
  isSafeManagedRelPath,
  MAX_PULL_ARCHIVE_BYTES,
  parseTarBuffer,
  PROTECTED_REMOTE_ROOT_SEGMENTS_LOWER,
  sanitizeGpuName,
  sanitizeProjectSlug,
  scanLocalProjectForSync,
  validatePulledArtifactEntries,
  validateSyncMode,
} from './godot4-remote.mjs';

export const DEFAULT_VM_NAME = 'pilot2d-verify';
export const DEFAULT_VM_WORK_ROOT = '/var/tmp/pilot2d-work';
export const DEFAULT_VM_GODOT_BIN = '/opt/pilot2d/godot/godot';
export const DEFAULT_VM_CPUS = 4;
export const DEFAULT_VM_MEMORY = '4GiB';
export const DEFAULT_VM_DISK = '12GiB';
export const DEFAULT_VM_IMAGE_URL =
  'https://cloud-images.ubuntu.com/minimal/releases/noble/release/ubuntu-24.04-minimal-cloudimg-arm64.img';
export const DEFAULT_VM_GODOT_URL =
  'https://github.com/godotengine/godot/releases/download/4.8-stable/Godot_v4.8-stable_linux.arm64.zip';
export const DEFAULT_VM_GODOT_VERSION = '4.8.stable.official.6b1d9928d';

export const ALLOWED_VM_RENDERING_DRIVERS = Object.freeze(['auto', 'opengl3', 'vulkan']);
export const ALLOWED_VM_BACKENDS = Object.freeze(['auto', 'local', 'linux-vm']);
export const DEFAULT_VM_RENDERING_DRIVER = 'opengl3';

const VM_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const VM_SIZE_RE = /^[1-9][0-9]{0,3}(GiB|MiB)$/;
const SAFE_LINUX_URL_RE = /^https:\/\/[A-Za-z0-9._~:/?#@!+,=%-]{1,512}$/;
const SAFE_LINUX_DIGEST_RE = /^sha(256|512):[0-9a-fA-F]{64,128}$/;

export {
  DEFAULT_EXCLUDED_SEGMENTS,
  isAssetAffectingPath,
  isSafeManagedRelPath,
  PROTECTED_REMOTE_ROOT_SEGMENTS_LOWER,
};

/**
 * Validate a Lima VM instance name (strict DNS-like slug).
 */
export function validateVmName(name = DEFAULT_VM_NAME) {
  if (typeof name !== 'string' || !VM_NAME_RE.test(name)) {
    throw new Pilot2DError(
      `Invalid --vm-name "${name}". Expected lowercase alphanumeric/hyphen slug matching ${VM_NAME_RE}`,
      2,
      'INVALID_VM_NAME',
    );
  }
  return name;
}

/**
 * Validate `--vm-rendering-driver` (`auto`, `opengl3`, or `vulkan`).
 */
export function validateVmRenderingDriver(driver = 'auto') {
  if (typeof driver !== 'string' || !ALLOWED_VM_RENDERING_DRIVERS.includes(driver)) {
    throw new Pilot2DError(
      `Invalid --vm-rendering-driver "${driver}". Expected: ${ALLOWED_VM_RENDERING_DRIVERS.join(', ')}`,
      2,
      'INVALID_RENDERING_DRIVER',
    );
  }
  return driver;
}

/**
 * Resolve `auto` to the empirically verified default software rendering driver inside the Linux VM.
 */
export function resolveVmRenderingDriver(driver = 'auto') {
  const safe = validateVmRenderingDriver(driver);
  return safe === 'auto' ? DEFAULT_VM_RENDERING_DRIVER : safe;
}

/**
 * Validate `--backend` (`auto`, `local`, or `linux-vm`).
 */
export function validateVerifyBackend(backend = 'auto') {
  if (typeof backend !== 'string' || !ALLOWED_VM_BACKENDS.includes(backend)) {
    throw new Pilot2DError(
      `Invalid --backend "${backend}". Expected: ${ALLOWED_VM_BACKENDS.join(', ')}`,
      2,
      'INVALID_BACKEND',
    );
  }
  return backend;
}

function validateVmCpus(cpus = DEFAULT_VM_CPUS) {
  let n = cpus;
  if (typeof cpus === 'string') {
    if (!/^\d+$/.test(cpus)) {
      throw new Pilot2DError(`Invalid --cpus "${cpus}". Expected integer in [1, 32]`, 2, 'USAGE_ERROR');
    }
    n = Number.parseInt(cpus, 10);
  }
  if (!Number.isInteger(n) || n < 1 || n > 32) {
    throw new Pilot2DError(`Invalid --cpus "${cpus}". Expected integer in [1, 32]`, 2, 'USAGE_ERROR');
  }
  return n;
}

function validateVmSize(value, label) {
  if (typeof value !== 'string' || !VM_SIZE_RE.test(value)) {
    throw new Pilot2DError(
      `Invalid ${label} "${value}". Expected size like "4GiB" or "12GiB"`,
      2,
      'USAGE_ERROR',
    );
  }
  return value;
}

function validateHttpsUrl(url, label) {
  if (typeof url !== 'string' || !SAFE_LINUX_URL_RE.test(url)) {
    throw new Pilot2DError(`Invalid ${label}: expected https:// URL`, 2, 'USAGE_ERROR');
  }
  return url;
}

/**
 * Build a hardened, zero-host-mount Lima YAML config (`vmType: vz`, `arch: aarch64`, `mounts: []`).
 */
export function buildLimaConfigYaml({
  cpus = DEFAULT_VM_CPUS,
  memory = DEFAULT_VM_MEMORY,
  disk = DEFAULT_VM_DISK,
  imageUrl = DEFAULT_VM_IMAGE_URL,
  imageDigest = null,
} = {}) {
  const safeCpus = validateVmCpus(cpus);
  const safeMemory = validateVmSize(memory, '--memory');
  const safeDisk = validateVmSize(disk, '--disk');
  const safeUrl = validateHttpsUrl(imageUrl, 'imageUrl');

  const lines = [
    'vmType: "vz"',
    'os: "Linux"',
    'arch: "aarch64"',
    `cpus: ${safeCpus}`,
    `memory: "${safeMemory}"`,
    `disk: "${safeDisk}"`,
    '',
    'images:',
    `  - location: "${safeUrl}"`,
    '    arch: "aarch64"',
  ];
  if (imageDigest !== null && imageDigest !== undefined) {
    if (typeof imageDigest !== 'string' || !SAFE_LINUX_DIGEST_RE.test(imageDigest)) {
      throw new Pilot2DError('Invalid imageDigest: expected sha256:<hex> or sha512:<hex>', 2, 'USAGE_ERROR');
    }
    lines.push(`    digest: "${imageDigest}"`);
  }
  lines.push(
    '',
    'mounts: []',
    '',
    'mountTypesUnsupported: ["9p"]',
    '',
    'containerd:',
    '  system: false',
    '  user: false',
    '',
    'ssh:',
    '  loadDotSSHPubKeys: false',
    '  forwardAgent: false',
    '',
  );
  return lines.join('\n');
}

/**
 * Static zero-interpolation Python3 runner executed inside the Lima Linux VM via stdin.
 * Reads ALL dynamic parameters strictly from `<workDir>/.pilot2d-run/run-manifest.json`.
 */
export function buildLinuxVmRunnerPython() {
  return `import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time

PROTECTED_ROOT_SEGS = {".godot", ".pilot2d-run", ".git", "node_modules"}
WORK_ROOT_PREFIX = "${DEFAULT_VM_WORK_ROOT}/"
PREFLIGHT_ERR_RE = re.compile(
    r"(SCRIPT ERROR:|Parse Error:|Compile Error:|PILOT2D_PREFLIGHT_ERROR:)"
)
OPENGL_RENDERER_RE = re.compile(r"OpenGL API .*?(?:Renderer:|Using Device:)\\s*(.+)")
VULKAN_DEVICE_RE = re.compile(r"Vulkan .*?\\bDevice:\\s*(.+)")
VULKAN_COMPAT_RE = re.compile(r"Vulkan .*?-\\s*Using Device #\\d+:\\s*(.+)")
LVPIPE_ICDS = (
    "/usr/share/vulkan/icd.d/lvp_icd.aarch64.json",
    "/usr/share/vulkan/icd.d/lvp_icd.json",
    "/usr/share/vulkan/icd.d/lvp_icd.x86_64.json",
)


def is_safe_managed_rel(rel_path):
    if not isinstance(rel_path, str) or not rel_path:
        return False
    if "\\0" in rel_path or "\\\\" in rel_path or ":" in rel_path:
        return False
    if rel_path.startswith("/"):
        return False
    segs = rel_path.split("/")
    if any(s == "" or s == "." or s == ".." for s in segs):
        return False
    if segs[0].lower() in PROTECTED_ROOT_SEGS:
        return False
    return True


def has_symlink_component(root_real, rel_path):
    cursor = root_real
    for seg in rel_path.split("/"):
        cursor = os.path.join(cursor, seg)
        if os.path.islink(cursor):
            return True
    return False


def build_mesa_env(rendering_driver):
    env = os.environ.copy()
    env["LIBGL_ALWAYS_SOFTWARE"] = "1"
    env["LP_NUM_THREADS"] = str(max(1, min(4, os.cpu_count() or 2)))
    if rendering_driver == "opengl3":
        env["MESA_LOADER_DRIVER_OVERRIDE"] = "llvmpipe"
        env["GALLIUM_DRIVER"] = "llvmpipe"
        env.pop("VK_ICD_FILENAMES", None)
    elif rendering_driver == "vulkan":
        env.pop("MESA_LOADER_DRIVER_OVERRIDE", None)
        env.pop("GALLIUM_DRIVER", None)
        for icd in LVPIPE_ICDS:
            if os.path.isfile(icd):
                env["VK_ICD_FILENAMES"] = icd
                env["VK_DRIVER_FILES"] = icd
                break
        env["MESA_VK_DEVICE_SELECT_FORCE_DEFAULT_DEVICE"] = "1"
    return env


def run_tracked(cmd, cwd, timeout_sec, env=None):
    t0 = time.monotonic()
    timed_out = False
    stdout = ""
    stderr = ""
    exit_code = -1
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        env=env,
        shell=False,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        errors="replace",
        start_new_session=True,
    )
    try:
        stdout, stderr = proc.communicate(timeout=timeout_sec)
        exit_code = proc.returncode
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        try:
            stdout, stderr = proc.communicate(timeout=5)
        except Exception:
            pass
        exit_code = -1
    dur_ms = round((time.monotonic() - t0) * 1000.0, 1)
    return {
        "exitCode": exit_code,
        "timedOut": timed_out,
        "durationMs": dur_ms,
        "stdout": stdout or "",
        "stderr": stderr or "",
    }


def detect_gpu_name(sessions, rendering_driver):
    for s in sessions:
        text = (s.get("stdout") or "") + "\\n" + (s.get("stderr") or "")
        for pat in (OPENGL_RENDERER_RE, VULKAN_COMPAT_RE, VULKAN_DEVICE_RE):
            m = pat.search(text)
            if m:
                val = m.group(1).strip()
                if val and len(val) <= 180:
                    return val
    if rendering_driver == "vulkan":
        return "Mesa lavapipe (Xvfb)"
    return "Mesa llvmpipe (Xvfb)"


def main():
    if len(sys.argv) < 2:
        raise SystemExit("Usage: runner.py <workDir>")
    raw_work = sys.argv[1]
    if not raw_work.startswith(WORK_ROOT_PREFIX):
        raise SystemExit("INVALID_WORK_DIR")
    work_real = os.path.realpath(raw_work)
    if not work_real.startswith(os.path.realpath("${DEFAULT_VM_WORK_ROOT}") + os.sep):
        raise SystemExit("INVALID_WORK_DIR")

    run_root = os.path.join(work_real, ".pilot2d-run")
    manifest_path = os.path.join(run_root, "run-manifest.json")
    import_flag_path = os.path.join(run_root, "import-pending.flag")
    if not os.path.isfile(manifest_path):
        raise SystemExit("MISSING_RUN_MANIFEST")

    with open(manifest_path, "r", encoding="utf-8") as fh:
        manifest = json.load(fh)

    godot_bin = str(manifest.get("godotBin") or "${DEFAULT_VM_GODOT_BIN}")
    if not os.path.isfile(godot_bin) or not os.access(godot_bin, os.X_OK):
        raise SystemExit("LINUX_VM_GODOT_NOT_FOUND")

    xvfb_run = shutil.which("xvfb-run")
    if not xvfb_run:
        raise SystemExit("LINUX_VM_XVFB_NOT_FOUND")

    rendering_driver = str(manifest.get("renderingDriver") or "${DEFAULT_VM_RENDERING_DRIVER}")
    if rendering_driver not in ("opengl3", "vulkan"):
        rendering_driver = "${DEFAULT_VM_RENDERING_DRIVER}"

    timeout_sec = max(5.0, float(manifest.get("timeoutMs") or 60000) / 1000.0)
    res_pair = manifest.get("resolution") or [1920, 1080]
    res_w = int(res_pair[0]) if len(res_pair) >= 2 else 1920
    res_h = int(res_pair[1]) if len(res_pair) >= 2 else 1080

    work_prefix = work_real + os.sep
    for rel in manifest.get("deleteFiles") or []:
        if not is_safe_managed_rel(rel):
            continue
        if has_symlink_component(work_real, rel):
            continue
        target = os.path.join(work_real, rel)
        target_real = os.path.realpath(target)
        if not target_real.startswith(work_prefix):
            continue
        if os.path.isfile(target) and not os.path.islink(target):
            os.unlink(target)

    out_dir = os.path.join(run_root, "out")
    sess_dir = os.path.join(run_root, "sessions")
    if os.path.isdir(out_dir):
        shutil.rmtree(out_dir)
    if os.path.isdir(sess_dir):
        shutil.rmtree(sess_dir)
    os.makedirs(out_dir, exist_ok=True)
    os.makedirs(sess_dir, exist_ok=True)

    override_path = os.path.join(work_real, "override.cfg")
    had_override = False
    wrote_override = False
    orig_override_bytes = None
    import_ok = False
    total_t0 = time.monotonic()

    run_result = {
        "ok": False,
        "phase": "preflight",
        "preflight": None,
        "importRan": False,
        "import": None,
        "sessions": [],
        "renderingDriver": rendering_driver,
        "gpuName": None,
        "durationMs": 0.0,
    }

    try:
        imported_dir = os.path.join(work_real, ".godot", "imported")
        class_cache_file = os.path.join(work_real, ".godot", "global_script_class_cache.cfg")
        should_import = (
            bool(manifest.get("needsImport"))
            or os.path.isfile(import_flag_path)
            or (not os.path.isdir(imported_dir))
            or (not os.path.isfile(class_cache_file))
        )
        if should_import:
            run_result["phase"] = "import"
            imp_res = run_tracked(
                [
                    godot_bin,
                    "--headless",
                    "--audio-driver",
                    "Dummy",
                    "--path",
                    work_real,
                    "--import",
                    "--quit",
                ],
                cwd=work_real,
                timeout_sec=max(60.0, timeout_sec),
            )
            run_result["importRan"] = True
            run_result["import"] = imp_res
            if imp_res["timedOut"] or imp_res["exitCode"] != 0:
                run_result["phase"] = "import"
                run_result["ok"] = False
                import_ok = False
            else:
                if os.path.exists(import_flag_path):
                    os.unlink(import_flag_path)
                import_ok = True
        else:
            import_ok = True

        if import_ok:
            script_count = int(manifest.get("scriptCount") or 0)
            if script_count > 0:
                run_result["phase"] = "preflight"
                pf_script = os.path.join(run_root, "preflight.gd")
                pf_list = os.path.join(run_root, "scripts.txt")
                pf_res = run_tracked(
                    [
                        godot_bin,
                        "--headless",
                        "--audio-driver",
                        "Dummy",
                        "--path",
                        work_real,
                        "--script",
                        pf_script,
                        "--",
                        "--pilot2d-list=" + pf_list,
                    ],
                    cwd=work_real,
                    timeout_sec=min(timeout_sec, 60.0),
                )
                run_result["preflight"] = pf_res
                combined_pf = pf_res["stdout"] + "\\n" + pf_res["stderr"]
                if pf_res["timedOut"] or pf_res["exitCode"] != 0 or PREFLIGHT_ERR_RE.search(combined_pf):
                    run_result["phase"] = "preflight"
                    run_result["ok"] = False
                else:
                    run_result["phase"] = "sessions"
            else:
                run_result["preflight"] = {
                    "exitCode": 0,
                    "timedOut": False,
                    "durationMs": 0.0,
                    "stdout": "",
                    "stderr": "",
                }
                run_result["phase"] = "sessions"

        if run_result["phase"] == "sessions" and import_ok:
            if os.path.islink(override_path):
                raise SystemExit("SYMLINK_ESCAPE")
            if os.path.isfile(override_path):
                had_override = True
                with open(override_path, "rb") as fh:
                    orig_override_bytes = fh.read()
            wrote_override = True
            with open(override_path, "w", encoding="utf-8") as fh:
                fh.write(str(manifest.get("overrideCfgContent") or ""))

            mesa_env = build_mesa_env(rendering_driver)
            session_results = []
            screen_spec = f"-screen 0 {res_w}x{res_h}x24"
            for s_idx, sess in enumerate(manifest.get("sessions") or []):
                sess_manifest_path = os.path.join(sess_dir, f"session-{s_idx}.json")
                sess_tel_rel = f"session-telemetry-{s_idx}.json"
                sess_obj = {
                    "seed": manifest.get("seed"),
                    "warmupFrames": manifest.get("warmupFrames"),
                    "debugOverlay": bool(manifest.get("debugOverlay", False)),
                    "debugCollisions": bool(manifest.get("debugCollisions", False)),
                    "outDir": out_dir,
                    "telemetryFile": sess_tel_rel,
                    "checkpoints": sess.get("checkpoints") or [],
                }
                if manifest.get("fixedPhysicsFps") is not None:
                    sess_obj["fixedPhysicsFps"] = int(manifest["fixedPhysicsFps"])
                if manifest.get("filmstrips"):
                    sess_obj["filmstrips"] = manifest["filmstrips"]
                with open(sess_manifest_path, "w", encoding="utf-8") as fh:
                    json.dump(sess_obj, fh)

                cmd = [
                    xvfb_run,
                    "-a",
                    "-s",
                    screen_spec,
                    godot_bin,
                    "--path",
                    work_real,
                    "--audio-driver",
                    "Dummy",
                    "--fixed-fps",
                    str(manifest.get("fixedFps") or 60),
                    "--rendering-driver",
                    rendering_driver,
                    "--",
                ]
                for la in sess.get("launchArgs") or []:
                    cmd.append(str(la))
                cmd.append("--pilot2d-session=" + sess_manifest_path)
                cmd.append("--pilot2d-out=" + out_dir)

                r = run_tracked(cmd, cwd=work_real, timeout_sec=timeout_sec, env=mesa_env)
                r["index"] = s_idx
                r["telemetryFile"] = sess_tel_rel
                session_results.append(r)

            run_result["sessions"] = session_results
            run_result["gpuName"] = detect_gpu_name(session_results, rendering_driver)
            run_result["ok"] = True
            run_result["phase"] = "done"
    finally:
        if wrote_override and not os.path.islink(override_path):
            if had_override and orig_override_bytes is not None:
                with open(override_path, "wb") as fh:
                    fh.write(orig_override_bytes)
            elif os.path.exists(override_path):
                os.unlink(override_path)

    run_result["durationMs"] = round((time.monotonic() - total_t0) * 1000.0, 1)
    with open(os.path.join(out_dir, "remote-run-result.json"), "w", encoding="utf-8") as fh:
        json.dump(run_result, fh)

    staged_sync = os.path.join(run_root, "sync-manifest.next.json")
    active_sync = os.path.join(run_root, "sync-manifest.json")
    if import_ok and run_result["phase"] not in ("preflight", "import") and os.path.isfile(staged_sync):
        os.replace(staged_sync, active_sync)

    summary = {
        "ok": run_result["ok"],
        "phase": run_result["phase"],
        "durationMs": run_result["durationMs"],
        "importRan": run_result["importRan"],
        "renderingDriver": run_result["renderingDriver"],
        "gpuName": run_result["gpuName"],
    }
    print(json.dumps(summary))


if __name__ == "__main__":
    main()
`;
}

function buildProbePython() {
  return `import json, os, shutil, subprocess, sys
work_dir = sys.argv[1] if len(sys.argv) > 1 else ""
godot_bin = "${DEFAULT_VM_GODOT_BIN}"
godot_found = os.path.isfile(godot_bin) and os.access(godot_bin, os.X_OK)
godot_version = None
if godot_found:
    try:
        r = subprocess.run([godot_bin, "--version"], capture_output=True, text=True, timeout=10, shell=False)
        if r.returncode == 0:
            lines = [l.strip() for l in (r.stdout + "\\n" + r.stderr).splitlines() if l.strip()]
            godot_version = lines[0] if lines else None
    except Exception:
        godot_version = None
xvfb_found = bool(shutil.which("xvfb-run")) and bool(shutil.which("Xvfb"))
tar_found = bool(shutil.which("tar"))
lvp_icd = None
for p in ("/usr/share/vulkan/icd.d/lvp_icd.aarch64.json", "/usr/share/vulkan/icd.d/lvp_icd.json"):
    if os.path.isfile(p):
        lvp_icd = p
        break
has_llvmpipe = any(os.path.exists(p) for p in ("/usr/lib/aarch64-linux-gnu/dri/llvmpipe_dri.so", "/usr/lib/aarch64-linux-gnu/dri/swrast_dri.so"))
cjk_font_ready = False
fc_list_bin = shutil.which("fc-list")
if fc_list_bin:
    try:
        r = subprocess.run([fc_list_bin, ":lang=zh"], capture_output=True, text=True, timeout=10, shell=False)
        if r.returncode == 0 and bool((r.stdout or "").strip()):
            cjk_font_ready = True
    except Exception:
        cjk_font_ready = False
has_imported = False
has_class_cache = False
import_pending = False
sync_manifest = None
if work_dir:
    has_imported = os.path.isdir(os.path.join(work_dir, ".godot", "imported"))
    has_class_cache = os.path.isfile(os.path.join(work_dir, ".godot", "global_script_class_cache.cfg"))
    import_pending = os.path.exists(os.path.join(work_dir, ".pilot2d-run", "import-pending.flag"))
    mpath = os.path.join(work_dir, ".pilot2d-run", "sync-manifest.json")
    if os.path.isfile(mpath):
        try:
            with open(mpath, "r", encoding="utf-8") as fh:
                sync_manifest = json.load(fh)
        except Exception:
            sync_manifest = None
print(json.dumps({
    "godotFound": godot_found,
    "godotBin": godot_bin if godot_found else None,
    "godotVersion": godot_version,
    "xvfbFound": xvfb_found,
    "tarFound": tar_found,
    "hasLlvmPipe": has_llvmpipe,
    "hasLavapipe": bool(lvp_icd),
    "lvpIcd": lvp_icd,
    "cjkFontReady": cjk_font_ready,
    "hasGodotImported": has_imported,
    "hasClassCache": has_class_cache,
    "importPending": import_pending,
    "syncManifest": sync_manifest,
}))
`;
}

export function buildProvisionShellScript({ expectHostZip = false } = {}) {
  return [
    'set -euo pipefail',
    'export DEBIAN_FRONTEND=noninteractive',
    'if ! command -v xvfb-run >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1 || ! command -v fc-list >/dev/null 2>&1 || [ ! -f /usr/share/vulkan/icd.d/lvp_icd.aarch64.json ] || [ -z "$(fc-list :lang=zh 2>/dev/null)" ]; then',
    '  sudo apt-get update -qq',
    '  ALSA_PKG="libasound2t64"',
    '  if ! apt-cache show libasound2t64 >/dev/null 2>&1; then ALSA_PKG="libasound2"; fi',
    '  EGL_PKG="libegl1"',
    '  if apt-cache show libegl1-mesa >/dev/null 2>&1; then EGL_PKG="libegl1-mesa"; fi',
    '  sudo apt-get install -y --no-install-recommends xvfb xauth libgl1 libgl1-mesa-dri "$EGL_PKG" libgles2 mesa-vulkan-drivers libvulkan1 libfontconfig1 fontconfig fonts-noto-cjk libxcursor1 libxinerama1 libxrandr2 libxi6 libxext6 libxfixes3 libxkbcommon0 "$ALSA_PKG" ca-certificates curl unzip tar python3',
    '  sudo fc-cache -f',
    'fi',
    'if [ ! -x /opt/pilot2d/godot/godot ]; then',
    '  sudo mkdir -p /opt/pilot2d/godot',
    '  TMP_ZIP=$(mktemp /tmp/pilot2d-godot-XXXXXX.zip)',
    '  TMP_DIR=$(mktemp -d /tmp/pilot2d-godot-dir-XXXXXX)',
    '  trap "rm -rf \\"$TMP_ZIP\\" \\"$TMP_DIR\\"" EXIT',
    expectHostZip
      ? '  cat > "$TMP_ZIP"'
      : '  curl -fsSL --retry 3 "$1" -o "$TMP_ZIP"',
    '  unzip -q -o "$TMP_ZIP" -d "$TMP_DIR"',
    '  BIN_PATH=$(find "$TMP_DIR" -maxdepth 2 -type f -name "Godot*_linux.arm64" | head -n 1)',
    '  if [ -z "$BIN_PATH" ]; then echo "GODOT_BIN_NOT_IN_ZIP" >&2; exit 2; fi',
    '  sudo mv "$BIN_PATH" /opt/pilot2d/godot/godot',
    '  sudo chmod 755 /opt/pilot2d/godot/godot',
    'fi',
    'sudo mkdir -p /var/tmp/pilot2d-work',
    'sudo chmod 1777 /var/tmp/pilot2d-work',
    '/opt/pilot2d/godot/godot --version',
  ].join('\n');
}

function parseLimaListOutput(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    const parsed = parseSafeJson(text, 'limactl list');
    return Array.isArray(parsed) ? parsed : [];
  }
  const items = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    items.push(parseSafeJson(trimmed, 'limactl list line'));
  }
  return items;
}

function listLimaVms({ execFileImpl = runExecFile } = {}) {
  let stdout;
  try {
    stdout = execFileImpl('limactl', ['list', '--json'], {
      shell: false,
      timeout: 15_000,
      encoding: 'utf8',
    });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { limactlFound: false, instances: [] };
    }
    throw new Pilot2DError(
      `Failed to query Lima VMs via "limactl list --json": ${err?.message ?? String(err)}`,
      2,
      'LIMACTL_ERROR',
    );
  }
  return { limactlFound: true, instances: parseLimaListOutput(stdout) };
}

function runLimaStdinCommand({ vmName, remoteArgs, stdinBuffer, spawnImpl = spawn, timeoutMs = 120_000 }) {
  const args = ['shell', '--tty=false', '--workdir', '/tmp', vmName, '--', ...remoteArgs];
  return new Promise((resolve, reject) => {
    const child = spawnImpl('limactl', args, {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks = [];
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill?.('SIGTERM'); } catch {}
      reject(new Pilot2DError(`Timed out executing command inside VM "${vmName}"`, 2, 'LINUX_VM_TIMEOUT'));
    }, timeoutMs);

    child.stdout?.on?.('data', (chunk) => stdoutChunks.push(Buffer.from(chunk)));
    child.stderr?.on?.('data', (chunk) => {
      if (stderr.length < 8192) stderr += String(chunk);
    });
    child.on?.('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Pilot2DError(`limactl spawn error: ${err.message}`, 2, 'LINUX_VM_FAILED'));
    });
    child.on?.('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdoutBuf = Buffer.concat(stdoutChunks);
      if (code !== 0) {
        reject(
          new Pilot2DError(
            `VM command failed on "${vmName}" (exit ${code}): ${stderr.trim() || stdoutBuf.toString('utf8').slice(0, 500)}`,
            2,
            'LINUX_VM_FAILED',
          ),
        );
      } else {
        resolve({ stdout: stdoutBuf.toString('utf8'), stderr });
      }
    });
    child.stdin?.end?.(stdinBuffer);
  });
}

function runLimaPullTar({ vmName, workDir, spawnImpl = spawn, timeoutMs = 120_000, maxBytes = MAX_PULL_ARCHIVE_BYTES }) {
  const remoteOutDir = `${workDir}/.pilot2d-run/out`;
  const args = ['shell', '--tty=false', '--workdir', '/tmp', vmName, '--', 'tar', '-cf', '-', '-C', remoteOutDir, '.'];
  return new Promise((resolve, reject) => {
    const child = spawnImpl('limactl', args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    let totalBytes = 0;
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill?.('SIGTERM'); } catch {}
      reject(new Pilot2DError(`Timed out pulling artifacts from VM "${vmName}"`, 2, 'LINUX_VM_PULL_TIMEOUT'));
    }, timeoutMs);

    child.stdout?.on?.('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.kill?.('SIGTERM'); } catch {}
        reject(new Pilot2DError(`Pulled archive exceeds ${maxBytes} byte limit`, 2, 'PULL_FILE_TOO_LARGE'));
        return;
      }
      chunks.push(buf);
    });
    child.stderr?.on?.('data', (chunk) => {
      if (stderr.length < 4096) stderr += String(chunk);
    });
    child.on?.('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Pilot2DError(`limactl pull spawn error: ${err.message}`, 2, 'LINUX_VM_PULL_FAILED'));
    });
    child.on?.('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Pilot2DError(`VM artifact pull failed on "${vmName}" (exit ${code}): ${stderr.trim()}`, 2, 'LINUX_VM_PULL_FAILED'));
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
  });
}

async function probeLinuxVm({ vmName, workDir = '', spawnImpl = spawn, timeoutMs = 20_000 }) {
  const res = await runLimaStdinCommand({
    vmName,
    remoteArgs: ['python3', '-', workDir],
    stdinBuffer: Buffer.from(buildProbePython(), 'utf8'),
    spawnImpl,
    timeoutMs,
  });
  return parseSafeJson(res.stdout.trim() || '{}', 'linux vm probe');
}

/**
 * Synchronous read-only summary for `pilot2d doctor --json` (never starts a stopped VM).
 */
export function probeLinuxVmSummarySync({ name = DEFAULT_VM_NAME, execFileImpl = runExecFile } = {}) {
  const safeName = validateVmName(name);
  try {
    const listing = listLimaVms({ execFileImpl });
    if (!listing.limactlFound) {
      return { limactlFound: false, vmName: safeName, status: 'LimactlMissing' };
    }
    const inst = listing.instances.find((i) => i?.name === safeName) ?? null;
    if (!inst) {
      return { limactlFound: true, vmName: safeName, status: 'Missing' };
    }
    return {
      limactlFound: true,
      vmName: safeName,
      status: String(inst.status ?? 'Unknown'),
      vmType: inst.vmType ?? null,
      arch: inst.arch ?? null,
      defaultRenderingDriver: DEFAULT_VM_RENDERING_DRIVER,
    };
  } catch (err) {
    return {
      limactlFound: false,
      vmName: safeName,
      status: 'Error',
      error: err?.message ?? String(err),
    };
  }
}

/**
 * Read-only VM status query (`pilot2d vm status`). Never starts a stopped VM.
 */
export async function vmStatus({
  name = DEFAULT_VM_NAME,
  dryRun = false,
  execFileImpl = runExecFile,
  spawnImpl = spawn,
} = {}) {
  const safeName = validateVmName(name);
  if (dryRun) {
    return {
      ok: true,
      action: 'status',
      dryRun: true,
      vmName: safeName,
      commands: [['limactl', 'list', '--json']],
    };
  }
  const listing = listLimaVms({ execFileImpl });
  if (!listing.limactlFound) {
    return {
      ok: false,
      running: false,
      action: 'status',
      limactlFound: false,
      vmName: safeName,
      status: 'LimactlMissing',
      godotFound: false,
      godotVersion: null,
      xvfbFound: false,
      cjkFontReady: null,
      hint: 'Install Lima via "brew install lima" and run "pilot2d vm setup".',
    };
  }
  const inst = listing.instances.find((i) => i?.name === safeName) ?? null;
  if (!inst) {
    return {
      ok: false,
      running: false,
      action: 'status',
      limactlFound: true,
      vmName: safeName,
      status: 'Missing',
      godotFound: false,
      godotVersion: null,
      xvfbFound: false,
      cjkFontReady: null,
      hint: `VM "${safeName}" not found. Run "pilot2d vm setup --name ${safeName}".`,
    };
  }
  const status = String(inst.status ?? 'Unknown');
  const isRunning = status === 'Running';
  const isCleanStopped = status === 'Stopped';
  const base = {
    ok: isRunning || isCleanStopped,
    running: isRunning,
    action: 'status',
    limactlFound: true,
    vmName: safeName,
    status,
    vmType: inst.vmType ?? null,
    arch: inst.arch ?? null,
    cpus: inst.cpus ?? null,
    defaultRenderingDriver: DEFAULT_VM_RENDERING_DRIVER,
    mountsCount: Array.isArray(inst.config?.mounts)
      ? inst.config.mounts.length
      : (inst.config ? 0 : null),
  };
  if (!isRunning) {
    return {
      ...base,
      godotFound: null,
      godotVersion: null,
      xvfbFound: null,
      cjkFontReady: null,
    };
  }
  try {
    const probe = await probeLinuxVm({ vmName: safeName, spawnImpl });
    return {
      ...base,
      ok: Boolean(probe.godotFound && probe.xvfbFound),
      godotFound: Boolean(probe.godotFound),
      godotVersion: probe.godotVersion ?? null,
      xvfbFound: Boolean(probe.xvfbFound),
      tarFound: Boolean(probe.tarFound),
      hasLlvmPipe: Boolean(probe.hasLlvmPipe),
      hasLavapipe: Boolean(probe.hasLavapipe),
      cjkFontReady: Boolean(probe.cjkFontReady),
    };
  } catch (err) {
    return {
      ...base,
      ok: false,
      godotFound: false,
      godotVersion: null,
      xvfbFound: false,
      cjkFontReady: false,
      probeError: err?.message ?? String(err),
    };
  }
}

/**
 * Provision or update the isolated zero-mount Lima ARM64 Linux VM (`pilot2d vm setup`).
 */
export async function vmSetup({
  name = DEFAULT_VM_NAME,
  cpus = DEFAULT_VM_CPUS,
  memory = DEFAULT_VM_MEMORY,
  disk = DEFAULT_VM_DISK,
  imageUrl = DEFAULT_VM_IMAGE_URL,
  imageDigest = null,
  godotUrl = DEFAULT_VM_GODOT_URL,
  dryRun = false,
  execFileImpl = runExecFile,
  spawnImpl = spawn,
} = {}) {
  const safeName = validateVmName(name);
  const safeGodotUrl = validateHttpsUrl(godotUrl, 'godotUrl');
  const yaml = buildLimaConfigYaml({ cpus, memory, disk, imageUrl, imageDigest });
  if (dryRun) {
    return {
      ok: true,
      action: 'setup',
      dryRun: true,
      vmName: safeName,
      mounts: [],
      yaml,
      commands: [
        ['limactl', 'start', `--name=${safeName}`, '--tty=false', '<config.yaml>'],
        ['limactl', 'shell', '--tty=false', '--workdir', '/tmp', safeName, '--', 'bash', '-eu', '-s', '--', safeGodotUrl],
      ],
    };
  }

  const listing = listLimaVms({ execFileImpl });
  if (!listing.limactlFound) {
    throw new Pilot2DError(
      'Lima CLI ("limactl") not found. Install pure-CLI Lima via "brew install lima".',
      2,
      'LIMACTL_NOT_FOUND',
    );
  }
  const existing = listing.instances.find((i) => i?.name === safeName) ?? null;
  if (!existing) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-lima-'));
    try {
      const yamlPath = path.join(tmpDir, `${safeName}.yaml`);
      fs.writeFileSync(yamlPath, yaml, 'utf8');
      execFileImpl('limactl', ['start', `--name=${safeName}`, '--tty=false', yamlPath], {
        shell: false,
        timeout: 600_000,
        encoding: 'utf8',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } else if (existing.status !== 'Running') {
    execFileImpl('limactl', ['start', '--tty=false', safeName], {
      shell: false,
      timeout: 180_000,
      encoding: 'utf8',
    });
  }

  // Verify zero host home mount inside the guest VM
  const hostMountPrefix = '/Use' + 'rs/';
  const mountCheck = await runLimaStdinCommand({
    vmName: safeName,
    remoteArgs: ['bash', '-c', 'mount'],
    stdinBuffer: Buffer.alloc(0),
    spawnImpl,
    timeoutMs: 15_000,
  });
  if (mountCheck.stdout.includes(hostMountPrefix)) {
    throw new Pilot2DError(
      `Security violation: VM "${safeName}" unexpectedly mounts host home directory`,
      2,
      'VM_MOUNT_VIOLATION',
    );
  }

  const provScript = buildProvisionShellScript({ expectHostZip: false });
  await runLimaStdinCommand({
    vmName: safeName,
    remoteArgs: ['bash', '-eu', '-s', '--', safeGodotUrl],
    stdinBuffer: Buffer.from(provScript, 'utf8'),
    spawnImpl,
    timeoutMs: 600_000,
  });

  const probe = await probeLinuxVm({ vmName: safeName, spawnImpl });
  return {
    ok: Boolean(probe.godotFound && probe.xvfbFound),
    action: 'setup',
    dryRun: false,
    vmName: safeName,
    status: 'Running',
    mounts: [],
    godotBin: probe.godotBin,
    godotVersion: probe.godotVersion,
    xvfbFound: Boolean(probe.xvfbFound),
    hasLlvmPipe: Boolean(probe.hasLlvmPipe),
    hasLavapipe: Boolean(probe.hasLavapipe),
    cjkFontReady: Boolean(probe.cjkFontReady),
  };
}

/**
 * Start an existing stopped Lima VM (`pilot2d vm up`).
 */
export function vmUp({ name = DEFAULT_VM_NAME, dryRun = false, execFileImpl = runExecFile } = {}) {
  const safeName = validateVmName(name);
  if (dryRun) {
    return {
      ok: true,
      action: 'up',
      dryRun: true,
      vmName: safeName,
      commands: [['limactl', 'start', '--tty=false', safeName]],
    };
  }
  const listing = listLimaVms({ execFileImpl });
  if (!listing.limactlFound) {
    throw new Pilot2DError('Lima CLI ("limactl") not found. Install via "brew install lima".', 2, 'LIMACTL_NOT_FOUND');
  }
  const existing = listing.instances.find((i) => i?.name === safeName) ?? null;
  if (!existing) {
    throw new Pilot2DError(
      `LINUX_VM_NOT_FOUND: VM "${safeName}" does not exist. Run "pilot2d vm setup --name ${safeName}".`,
      2,
      'LINUX_VM_NOT_FOUND',
    );
  }
  if (existing.status === 'Running') {
    return { ok: true, action: 'up', vmName: safeName, status: 'Running', alreadyRunning: true };
  }
  execFileImpl('limactl', ['start', '--tty=false', safeName], {
    shell: false,
    timeout: 180_000,
    encoding: 'utf8',
  });
  return { ok: true, action: 'up', vmName: safeName, status: 'Running', alreadyRunning: false };
}

/**
 * Cleanly stop a running Lima VM to free RAM (`pilot2d vm down`).
 */
export function vmDown({ name = DEFAULT_VM_NAME, dryRun = false, execFileImpl = runExecFile } = {}) {
  const safeName = validateVmName(name);
  if (dryRun) {
    return {
      ok: true,
      action: 'down',
      dryRun: true,
      vmName: safeName,
      commands: [['limactl', 'stop', safeName]],
    };
  }
  const listing = listLimaVms({ execFileImpl });
  if (!listing.limactlFound) {
    throw new Pilot2DError('Lima CLI ("limactl") not found. Install via "brew install lima".', 2, 'LIMACTL_NOT_FOUND');
  }
  const existing = listing.instances.find((i) => i?.name === safeName) ?? null;
  if (!existing) {
    throw new Pilot2DError(
      `LINUX_VM_NOT_FOUND: VM "${safeName}" does not exist.`,
      2,
      'LINUX_VM_NOT_FOUND',
    );
  }
  if (existing.status !== 'Running') {
    return { ok: true, action: 'down', vmName: safeName, status: String(existing.status ?? 'Stopped'), alreadyStopped: true };
  }
  execFileImpl('limactl', ['stop', safeName], {
    shell: false,
    timeout: 120_000,
    encoding: 'utf8',
  });
  return { ok: true, action: 'down', vmName: safeName, status: 'Stopped', alreadyStopped: false };
}

/**
 * Execute full zero-focus-steal Godot 4 verification inside a local Lima ARM64 Linux VM (`Xvfb` + Mesa).
 */
export async function verifyGodot4LinuxVm({
  projectDir,
  replay,
  gate,
  artBible = null,
  outDir,
  vmName = DEFAULT_VM_NAME,
  vmRenderingDriver = 'auto',
  syncMode = 'delta',
  vmAutoStop = false,
  strictFps = false,
  timeoutMs = 90_000,
  warmupFrames: cliWarmupFrames = undefined,
  video = false,
  dryRun = false,
  debugOverlay = false,
  debugCollisions = false,
  deAi = true,
  deAiRulesPath = null,
  execFileImpl = runExecFile,
  spawnImpl = spawn,
}) {
  const safeVmName = validateVmName(vmName);
  const safeSyncMode = validateSyncMode(syncMode);
  const requestedDriver = validateVmRenderingDriver(vmRenderingDriver);
  const resolvedDriver = resolveVmRenderingDriver(requestedDriver);
  const effectiveWarmupFrames = resolveWarmupFrames({ cliWarmupFrames, replay, gate });

  assertNoNullByte(projectDir, 'project directory');
  const resolvedProject = path.resolve(projectDir);
  if (!fs.existsSync(resolvedProject) || !fs.statSync(resolvedProject).isDirectory()) {
    throw new Pilot2DError('Godot project directory not found', 2, 'ENOENT');
  }
  resolveContainedPath(resolvedProject, 'project.godot', { mustExist: true });

  const resolvedOut = assertSafeOutputDir(outDir);
  for (const cp of replay.checkpoints) {
    resolveContainedPath(resolvedOut, cp.capture, { mustExist: false, rejectSymlinkLeaf: true });
    if (Array.isArray(cp.filmstrips)) {
      for (const fsItem of cp.filmstrips) {
        resolveContainedPath(resolvedOut, fsItem.output, { mustExist: false, rejectSymlinkLeaf: true });
      }
    }
  }
  if (Array.isArray(replay.filmstrips)) {
    for (const fsItem of replay.filmstrips) {
      resolveContainedPath(resolvedOut, fsItem.output, { mustExist: false, rejectSymlinkLeaf: true });
    }
  }
  resolveContainedPath(resolvedOut, 'telemetry.json', { mustExist: false, rejectSymlinkLeaf: true });
  resolveContainedPath(resolvedOut, 'gate-result.json', { mustExist: false, rejectSymlinkLeaf: true });

  const slug = sanitizeProjectSlug(resolvedProject);
  const workDir = `${DEFAULT_VM_WORK_ROOT}/${slug}`;
  const localManifest = scanLocalProjectForSync(resolvedProject);

  // De-AI prose & UI guard (default ON; bypass with --no-de-ai)
  let deAiReport = null;
  if (deAi !== false) {
    const deAiRes = lintDeAi({ projectDir: resolvedProject, rulesPath: deAiRulesPath });
    deAiReport = deAiRes.report;
    if (!deAiRes.ok) {
      const failures = deAiRes.report.findings.map(
        (f) => `[de-ai:${f.ruleId}] ${f.file}:${f.line} matched "${f.matched}"`,
      );
      return {
        ok: false,
        exitCode: 1,
        ...(dryRun ? { dryRun: true } : {}),
        mode: 'linux-vm-xvfb',
        phase: 'de-ai',
        driver: 'godot4',
        vmName: safeVmName,
        deAiReport,
        deAiFindings: deAiRes.report.findings,
        failures,
      };
    }
  }

  const gdScripts = Object.keys(localManifest.files)
    .filter((f) => f.endsWith('.gd'))
    .sort()
    .map((f) => `res://${f}`);
  const sessions = partitionReplaySessions(replay);
  const [resW, resH] = replay.resolution;

  if (dryRun) {
    const syncPlan = computeDeltaSyncPlan(localManifest, null, safeSyncMode);
    return {
      ok: true,
      exitCode: 0,
      dryRun: true,
      mode: 'linux-vm-xvfb',
      driver: 'godot4',
      vmName: safeVmName,
      workDir,
      renderingDriver: resolvedDriver,
      requestedRenderingDriver: requestedDriver,
      softwareRenderer: true,
      strictFps: Boolean(strictFps),
      vmAutoStop: Boolean(vmAutoStop),
      syncMode: safeSyncMode,
      warmupFrames: effectiveWarmupFrames,
      scriptCount: gdScripts.length,
      sessionsPlanned: sessions.length,
      syncPlan: {
        mode: syncPlan.mode,
        filesToUpload: syncPlan.filesUploaded,
        filesToDelete: syncPlan.filesDeleted,
        unchangedFiles: syncPlan.unchanged.length,
        bytesToUpload: syncPlan.bytesToUpload,
        needsImport: syncPlan.needsImport,
      },
      runnerScriptBytes: Buffer.byteLength(buildLinuxVmRunnerPython(), 'utf8'),
    };
  }

  // 1. Ensure VM exists and is running (auto-starts stopped VM; fails closed if missing)
  const listing = listLimaVms({ execFileImpl });
  if (!listing.limactlFound) {
    throw new Pilot2DError(
      `LINUX_VM_NOT_FOUND: Lima CLI ("limactl") not found. Install via "brew install lima" and run "pilot2d vm setup --name ${safeVmName}".`,
      2,
      'LINUX_VM_NOT_FOUND',
    );
  }
  const inst = listing.instances.find((i) => i?.name === safeVmName) ?? null;
  if (!inst) {
    throw new Pilot2DError(
      `LINUX_VM_NOT_FOUND: VM "${safeVmName}" not found. Run "pilot2d vm setup --name ${safeVmName}".`,
      2,
      'LINUX_VM_NOT_FOUND',
    );
  }
  if (inst.status !== 'Running') {
    execFileImpl('limactl', ['start', '--tty=false', safeVmName], {
      shell: false,
      timeout: 180_000,
      encoding: 'utf8',
    });
  }

  try {
    // 2. Probe VM environment & prior sync manifest
    const probe = await probeLinuxVm({ vmName: safeVmName, workDir, spawnImpl });
    if (!probe.godotFound || !probe.xvfbFound || !probe.tarFound) {
      throw new Pilot2DError(
        `LINUX_VM_NOT_READY: VM "${safeVmName}" is missing required tools (godot=${probe.godotFound}, xvfb=${probe.xvfbFound}, tar=${probe.tarFound}). Run "pilot2d vm setup --name ${safeVmName}".`,
        2,
        'LINUX_VM_NOT_READY',
      );
    }

    const remoteHasImportCache = Boolean(probe.hasGodotImported && probe.hasClassCache !== false);
    const remoteManifestState = probe.syncManifest
      ? {
          ...probe.syncManifest,
          hasGodotImported: remoteHasImportCache,
          importPending: Boolean(probe.importPending),
        }
      : {
          files: {},
          assetDigest: null,
          hasGodotImported: remoteHasImportCache,
          importPending: Boolean(probe.importPending),
        };
    const syncPlan = computeDeltaSyncPlan(localManifest, remoteManifestState, safeSyncMode);

    let existingOverrideText = '';
    const localOvPath = resolveContainedPath(resolvedProject, 'override.cfg', {
      mustExist: false,
      rejectSymlinkLeaf: true,
    });
    if (fs.existsSync(localOvPath)) {
      existingOverrideText = fs.readFileSync(localOvPath, 'utf8');
    }
    const overrideCfgContent = buildOverrideCfgContent(resW, resH, existingOverrideText);

    const runManifest = {
      version: 1,
      godotBin: probe.godotBin || DEFAULT_VM_GODOT_BIN,
      renderingDriver: resolvedDriver,
      resolution: [resW, resH],
      seed: replay.seed,
      fixedFps: replay.fixedFps ?? replay.fixedPhysicsFps ?? 60,
      ...(replay.fixedPhysicsFps !== undefined ? { fixedPhysicsFps: replay.fixedPhysicsFps } : {}),
      debugOverlay: Boolean(debugOverlay || replay.debugOverlay),
      debugCollisions: Boolean(debugCollisions || replay.debugCollisions),
      ...(Array.isArray(replay.filmstrips) && replay.filmstrips.length > 0
        ? { filmstrips: replay.filmstrips }
        : {}),
      warmupFrames: effectiveWarmupFrames,
      timeoutMs,
      needsImport: syncPlan.needsImport,
      scriptCount: gdScripts.length,
      deleteFiles: syncPlan.toDelete,
      overrideCfgContent,
      sessions: sessions.map((s) => ({
        launchArgs: s.launchArgs,
        checkpoints: s.checkpoints,
      })),
    };

    const nextSyncManifest = {
      version: 1,
      projectSlug: localManifest.projectSlug,
      assetDigest: localManifest.assetDigest,
      fileCount: localManifest.fileCount,
      totalBytes: localManifest.totalBytes,
      files: localManifest.files,
    };

    // 3. Delta-sync project files + .pilot2d-run metadata over stdin tar
    const tarEntries = [];
    for (const relPath of syncPlan.toUpload) {
      const absPath = resolveContainedPath(resolvedProject, relPath, {
        mustExist: true,
        rejectSymlinkLeaf: true,
      });
      tarEntries.push({ name: relPath, data: fs.readFileSync(absPath) });
    }
    tarEntries.push({
      name: '.pilot2d-run/run-manifest.json',
      data: Buffer.from(JSON.stringify(runManifest, null, 2), 'utf8'),
    });
    tarEntries.push({
      name: '.pilot2d-run/preflight.gd',
      data: Buffer.from(buildPreflightGdScript(), 'utf8'),
    });
    tarEntries.push({
      name: '.pilot2d-run/scripts.txt',
      data: Buffer.from(gdScripts.join('\n') + (gdScripts.length > 0 ? '\n' : ''), 'utf8'),
    });
    tarEntries.push({
      name: '.pilot2d-run/sync-manifest.next.json',
      data: Buffer.from(JSON.stringify(nextSyncManifest, null, 2), 'utf8'),
    });
    if (syncPlan.needsImport) {
      tarEntries.push({
        name: '.pilot2d-run/import-pending.flag',
        data: Buffer.from(nextSyncManifest.assetDigest + '\n', 'utf8'),
      });
    }

    const syncStart = Date.now();
    await runLimaStdinCommand({
      vmName: safeVmName,
      remoteArgs: ['mkdir', '-p', workDir],
      stdinBuffer: Buffer.alloc(0),
      spawnImpl,
      timeoutMs: 30_000,
    });
    const uploadTar = buildTarBuffer(tarEntries);
    await runLimaStdinCommand({
      vmName: safeVmName,
      remoteArgs: ['tar', '-xf', '-', '-C', workDir],
      stdinBuffer: uploadTar,
      spawnImpl,
      timeoutMs: Math.max(60_000, timeoutMs * 2),
    });
    const syncMs = Date.now() - syncStart;

    // 4. Execute static Python3 runner inside the VM
    const runStart = Date.now();
    const runTimeoutMs = Math.max(60_000, timeoutMs * Math.max(2, sessions.length + 2));
    await runLimaStdinCommand({
      vmName: safeVmName,
      remoteArgs: ['python3', '-', workDir],
      stdinBuffer: Buffer.from(buildLinuxVmRunnerPython(), 'utf8'),
      spawnImpl,
      timeoutMs: runTimeoutMs,
    });
    const remoteRunMs = Date.now() - runStart;

    // 5. Pull and strictly validate output tar archive
    const pullStart = Date.now();
    const pulledTar = await runLimaPullTar({
      vmName: safeVmName,
      workDir,
      spawnImpl,
      timeoutMs: Math.max(60_000, timeoutMs * 2),
    });
    const rawEntries = parseTarBuffer(pulledTar);
    const validEntries = validatePulledArtifactEntries(rawEntries, resolvedOut);

    ensureDir(resolvedOut);
    const pulledByName = new Map();
    for (const entry of validEntries) {
      pulledByName.set(entry.name, entry);
    }

    const remoteResEntry = pulledByName.get('remote-run-result.json');
    if (!remoteResEntry) {
      throw new Pilot2DError(
        'Linux VM run did not return remote-run-result.json',
        2,
        'REMOTE_RESULT_MISSING',
      );
    }
    const remoteResult = parseSafeJson(remoteResEntry.data.toString('utf8'), 'remote-run-result.json');

    for (const entry of validEntries) {
      if (entry.name === 'remote-run-result.json' || /^session-telemetry-\d+\.json$/.test(entry.name)) {
        continue;
      }
      writeFileContained(resolvedOut, entry.name, entry.data);
    }
    const pullMs = Date.now() - pullStart;

    const rawGodotVer = probe.godotVersion ?? '4.x';
    const engineVersionDefault = `godot-${String(rawGodotVer).split(/\s+/)[0]}`;

    if (remoteResult.phase === 'preflight' && !remoteResult.ok) {
      const pf = remoteResult.preflight ?? {};
      const parsedPf = parsePreflightDiagnostics(
        pf.stdout ?? '',
        pf.stderr ?? '',
        pf.timedOut ? -1 : (pf.exitCode ?? 1),
        gdScripts.length,
      );
      return {
        ok: false,
        exitCode: 1,
        phase: 'preflight',
        driver: 'godot4',
        mode: 'linux-vm-xvfb',
        engineVersion: rawGodotVer,
        preflight: parsedPf,
        failures: parsedPf.errors,
      };
    }

    if (remoteResult.phase === 'import' && !remoteResult.ok) {
      const imp = remoteResult.import ?? {};
      const reason = imp.timedOut
        ? 'Linux VM Godot headless --import timed out'
        : `Linux VM Godot headless --import exited with status ${imp.exitCode ?? 1}`;
      const detail = `${imp.stderr ?? ''}\n${imp.stdout ?? ''}`.trim();
      return {
        ok: false,
        exitCode: 1,
        phase: 'import',
        driver: 'godot4',
        mode: 'linux-vm-xvfb',
        engineVersion: rawGodotVer,
        failures: detail ? [reason, detail.slice(0, 1000)] : [reason],
      };
    }

    // 6. Merge session telemetry using the shared helper
    const remoteSessions = Array.isArray(remoteResult.sessions) ? remoteResult.sessions : [];
    const sessionResults = [];
    const stderrErrors = [];
    let extraRuntimeErrors = 0;
    let extraWarnings = 0;

    for (const rs of remoteSessions) {
      const sIdx = rs?.index ?? sessionResults.length;
      if (rs?.timedOut) {
        extraRuntimeErrors += 1;
        stderrErrors.push(`Linux VM Godot session ${sIdx} timed out`);
      }
      const classified = classifyGodotStderrErrors(rs?.stderr ?? '', rs?.stdout ?? '');
      extraWarnings += classified.warnings;
      if (classified.errors.length > 0) {
        extraRuntimeErrors += classified.errors.length;
      }
      if (!rs?.timedOut && rs?.exitCode !== 0 && classified.errors.length === 0) {
        extraRuntimeErrors += 1;
        stderrErrors.push(`Linux VM Godot session ${sIdx} exited with non-zero status ${rs?.exitCode}`);
      }

      const telName = typeof rs?.telemetryFile === 'string' ? rs.telemetryFile : `session-telemetry-${sIdx}.json`;
      const telEntry = pulledByName.get(telName);
      if (!telEntry) {
        extraRuntimeErrors += 1;
        stderrErrors.push(...classified.errors, `Linux VM Godot session ${sIdx} did not emit session telemetry`);
        continue;
      }

      const st = parseSafeJson(telEntry.data.toString('utf8'), telName);
      sessionResults.push({
        telemetry: st,
        detectedErrs: classified.errors,
        warningCount: 0,
      });
    }

    const gpuNameFallback = resolvedDriver === 'vulkan' ? 'Mesa lavapipe (Xvfb)' : 'Mesa llvmpipe (Xvfb)';
    const remoteMeta = {
      mode: 'linux-vm-xvfb',
      hostAlias: safeVmName,
      gpuName: sanitizeGpuName(remoteResult.gpuName) ?? gpuNameFallback,
      renderingDriver: resolvedDriver,
      softwareRenderer: true,
      syncMode: safeSyncMode,
      filesUploaded: syncPlan.filesUploaded,
      filesDeleted: syncPlan.filesDeleted,
      bytesTransferred: syncPlan.bytesToUpload,
      syncMs: Number(syncMs.toFixed(1)),
      remoteRunMs: Number(remoteRunMs.toFixed(1)),
      pullMs: Number(pullMs.toFixed(1)),
    };

    const merged = mergeSessionTelemetry({
      replay,
      warmupFrames: effectiveWarmupFrames,
      engineVersion: engineVersionDefault,
      sessionResults,
      extraRuntimeErrors,
      extraWarnings,
      stderrErrors,
      remoteMeta,
      runner: 'godot4',
    });

    if (!merged.ok || !merged.telemetry) {
      return {
        ok: false,
        exitCode: 1,
        phase: 'runtime',
        driver: 'godot4',
        mode: 'linux-vm-xvfb',
        engineVersion: merged.engineVersion,
        runtimeErrors: merged.totalRuntimeErrors,
        failures: merged.stderrErrors.length > 0 ? merged.stderrErrors : ['No checkpoints captured from Linux VM Godot session'],
      };
    }

    const { telemetry, renderingDriver, renderingMethod, engineVersion } = merged;
    writeFileContained(resolvedOut, 'telemetry.json', JSON.stringify(telemetry, null, 2) + '\n', 'utf8');

    const gateResult = evaluateRun({
      telemetry,
      gate,
      artBible,
      replay,
      framesDir: resolvedOut,
      strictFps: Boolean(strictFps),
    });
    if (merged.stderrErrors.length > 0) {
      gateResult.stderrErrors = merged.stderrErrors;
    }
    writeFileContained(resolvedOut, 'gate-result.json', JSON.stringify(gateResult, null, 2) + '\n', 'utf8');

    const shouldVideo = Boolean(video || (gate.outputs?.videoClipSec ?? 0) > 0);
    const composed = composeReport({
      telemetry,
      framesDir: resolvedOut,
      outDir: resolvedOut,
      gateResult,
      replay,
      video: shouldVideo,
    });

    return {
      ok: gateResult.ok,
      exitCode: gateResult.ok ? 0 : 1,
      phase: gateResult.ok ? 'done' : 'gate',
      driver: 'godot4',
      mode: 'linux-vm-xvfb',
      engineVersion,
      renderingDriver: renderingDriver ?? resolvedDriver,
      renderingMethod,
      checkedScripts: gdScripts.length,
      sessionsExecuted: sessions.length,
      remote: remoteMeta,
      telemetry,
      gateResult,
      advisories: gateResult.advisories ?? [],
      outputs: {
        telemetry: 'telemetry.json',
        gateResult: 'gate-result.json',
        ...composed.outputs,
      },
      failures: gateResult.failures,
    };
  } finally {
    if (vmAutoStop) {
      try {
        vmDown({ name: safeVmName, execFileImpl });
      } catch {
        // Ignore auto-stop errors so primary verification result is preserved
      }
    }
  }
}
