import net from 'node:net';
import { spawn } from 'node:child_process';
import { Pilot2DError, parseSafeJson, runExecFile } from '../security/safe-io.mjs';

export const SSH_KEEPALIVE_ARGS = Object.freeze([
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=10',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=4',
]);

export const DEFAULT_REMOTE_BUSY_PROCS = Object.freeze([
  'UnrealBuildTool',
  'UnrealEditor*',
  'cl',
  'MSBuild',
  'blender*',
]);

const SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BUSY_PROC_RE = /^[A-Za-z0-9_.*-]{1,64}$/;

export function validateSshHost(host) {
  if (typeof host !== 'string' || !SSH_HOST_RE.test(host)) {
    throw new Pilot2DError(
      `Invalid SSH host "${host}". Must match ${SSH_HOST_RE}`,
      2,
      'INVALID_HOST',
    );
  }
  return host;
}

export function validateBusyProcPattern(pat) {
  if (typeof pat !== 'string' || !BUSY_PROC_RE.test(pat)) {
    throw new Pilot2DError(
      `Invalid busy process pattern "${pat}". Must match ${BUSY_PROC_RE}`,
      2,
      'INVALID_BUSY_PROC',
    );
  }
  return pat;
}

export function validateWindowsPath(winPath) {
  if (typeof winPath !== 'string' || winPath.trim().length === 0 || winPath.length > 260) {
    throw new Pilot2DError(
      `Invalid Windows path "${winPath}"`,
      2,
      'INVALID_WINDOWS_PATH',
    );
  }
  if (/[\x00-\x1f\x7f'"`$;|&<>]/.test(winPath)) {
    throw new Pilot2DError(
      `Unsafe characters in Windows path "${winPath}"`,
      2,
      'INVALID_WINDOWS_PATH',
    );
  }
  if (winPath.includes('..')) {
    throw new Pilot2DError(
      `Parent traversal ".." is not allowed in Windows path "${winPath}"`,
      2,
      'INVALID_WINDOWS_PATH',
    );
  }
  return winPath;
}

export function validatePort(port, label = 'port') {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Pilot2DError(
      `Invalid ${label}: ${port} (expected integer in 1..65535)`,
      2,
      'INVALID_PORT',
    );
  }
  return port;
}

export function encodePowerShellUtf16LE(script) {
  return Buffer.from(String(script), 'utf16le').toString('base64');
}

function buildSshPsArgs(host, psScript) {
  const encodedCommand = encodePowerShellUtf16LE(psScript);
  return {
    encodedCommand,
    sshArgs: [
      ...SSH_KEEPALIVE_ARGS,
      host,
      'powershell',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      encodedCommand,
    ],
  };
}

function resolveBusyPatterns(extraBusyProcesses) {
  const extraRaw =
    extraBusyProcesses !== undefined
      ? extraBusyProcesses
      : (process.env.PILOT2D_EXTRA_BUSY_PROCS ?? '');
  const extraList = Array.isArray(extraRaw)
    ? extraRaw
    : typeof extraRaw === 'string' && extraRaw.trim().length > 0
      ? extraRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  const merged = [];
  const seen = new Set();
  for (const pat of [...DEFAULT_REMOTE_BUSY_PROCS, ...extraList]) {
    validateBusyProcPattern(pat);
    if (!seen.has(pat)) {
      seen.add(pat);
      merged.push(pat);
    }
  }
  return merged;
}

function buildBusyCheckPsScript(patterns) {
  const quoted = patterns.map((p) => `'${p}'`).join(', ');
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$pats = @(${quoted})`,
    "$active = @(Get-Process | Where-Object { $n = $_.ProcessName; $pats | Where-Object { $n -like $_ } } | Select-Object -ExpandProperty ProcessName -Unique | Sort-Object)",
    'if ($active.Count -eq 0) { "[]" } else { ConvertTo-Json -InputObject @($active) -Compress }',
  ].join('; ');
}

function allocateFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function waitForLocalTcpPort(port, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    let timer = null;
    let activeSock = null;
    let settled = false;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (activeSock) {
        activeSock.destroy();
        activeSock = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onAbort = signal
      ? () => fail(new Pilot2DError(`Aborted waiting for SSH tunnel on 127.0.0.1:${port}`, 1, 'TUNNEL_ABORTED'))
      : null;

    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal && onAbort) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const attempt = () => {
      if (settled) return;
      const sock = net.connect({ host: '127.0.0.1', port });
      activeSock = sock;
      sock.once('connect', () => {
        sock.destroy();
        activeSock = null;
        succeed();
      });
      sock.once('error', () => {
        sock.destroy();
        activeSock = null;
        if (settled) return;
        if (Date.now() >= deadline) {
          fail(new Pilot2DError(`Timed out waiting for SSH tunnel on 127.0.0.1:${port}`, 1, 'TUNNEL_TIMEOUT'));
          return;
        }
        timer = setTimeout(() => {
          timer = null;
          attempt();
        }, 100);
      });
    };
    attempt();
  });
}

/**
 * Check whether the remote Windows GPU host is busy with compiling/rendering processes.
 * Runs a UTF-16LE `-EncodedCommand` over SSH with `shell: false`.
 */
export function checkRemoteGpuBusy({
  host,
  extraBusyProcesses,
  execFileImpl = runExecFile,
  dryRun = false,
} = {}) {
  const safeHost = validateSshHost(host);
  const checkedPatterns = resolveBusyPatterns(extraBusyProcesses);
  const script = buildBusyCheckPsScript(checkedPatterns);
  const { encodedCommand, sshArgs } = buildSshPsArgs(safeHost, script);

  if (dryRun) {
    return {
      busy: false,
      dryRun: true,
      activeProcesses: [],
      checkedPatterns,
      encodedCommand,
      sshArgs,
    };
  }

  let stdout;
  try {
    stdout = execFileImpl('ssh', sshArgs, { shell: false, timeout: 30_000, encoding: 'utf8' });
  } catch (err) {
    throw new Pilot2DError(
      `Failed to probe remote GPU busy state on "${safeHost}": ${err?.message ?? String(err)}`,
      1,
      'REMOTE_PROBE_FAILED',
    );
  }
  const trimmed = String(stdout ?? '').trim();
  let parsed = [];
  if (trimmed.length > 0) {
    const raw = parseSafeJson(trimmed, 'remote GPU busy probe');
    if (Array.isArray(raw)) {
      parsed = raw.map((x) => String(x));
    } else if (typeof raw === 'string' && raw.length > 0) {
      parsed = [raw];
    }
  }
  return {
    busy: parsed.length > 0,
    activeProcesses: parsed,
    checkedPatterns,
    encodedCommand,
    sshArgs,
  };
}

/**
 * Open a loopback-only SSH tunnel `127.0.0.1:<localPort>:127.0.0.1:<remotePort>` (`shell: false`).
 */
export async function openSshTunnel({
  host,
  remotePort = 8188,
  localPort = 0,
  spawnImpl = spawn,
  timeoutMs = 15_000,
  waitForPortImpl = waitForLocalTcpPort,
} = {}) {
  const safeHost = validateSshHost(host);
  const safeRemotePort = validatePort(remotePort, 'remotePort');
  const chosenLocalPort =
    localPort === 0 ? await allocateFreeLoopbackPort() : validatePort(localPort, 'localPort');

  const sshArgs = [
    ...SSH_KEEPALIVE_ARGS,
    '-N',
    '-L',
    `127.0.0.1:${chosenLocalPort}:127.0.0.1:${safeRemotePort}`,
    safeHost,
  ];

  const child = spawnImpl('ssh', sshArgs, {
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let closed = false;
  let exitInfo = null;
  let stderrBuf = '';
  child.stderr?.on?.('data', (chunk) => {
    if (stderrBuf.length < 2048) stderrBuf += String(chunk);
  });

  const exitPromise = new Promise((resolve) => {
    child.once?.('exit', (code, signal) => {
      exitInfo = { code, signal };
      resolve(exitInfo);
    });
    child.once?.('error', (err) => {
      exitInfo = { error: err };
      resolve(exitInfo);
    });
  });

  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      child.kill?.('SIGTERM');
    } catch {
      // process may already have exited
    }
    if (!exitInfo && typeof child.once === 'function') {
      await Promise.race([
        exitPromise,
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
      if (!exitInfo) {
        try {
          child.kill?.('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  };

  const portAbort = new AbortController();
  try {
    const earlyExit = new Promise((_, reject) => {
      exitPromise.then((info) => {
        if (!closed) {
          reject(
            new Pilot2DError(
              `SSH tunnel exited prematurely (${info?.error?.message ?? `code=${info?.code ?? info?.signal}`}): ${stderrBuf.trim()}`,
              1,
              'TUNNEL_FAILED',
            ),
          );
          portAbort.abort();
        }
      });
    });
    await Promise.race([waitForPortImpl(chosenLocalPort, timeoutMs, portAbort.signal), earlyExit]);
  } catch (err) {
    portAbort.abort();
    await close();
    throw err;
  } finally {
    portAbort.abort();
  }

  return {
    host: safeHost,
    remotePort: safeRemotePort,
    localPort: chosenLocalPort,
    endpoint: `http://127.0.0.1:${chosenLocalPort}`,
    sshArgs,
    close,
  };
}

/**
 * Inspect remote ComfyUI status and GPU busy state.
 */
export function remoteComfyStatus({
  host,
  port = 8188,
  comfyDir,
  busyProcs,
  dryRun = false,
  execFileImpl = runExecFile,
} = {}) {
  const safeHost = validateSshHost(host);
  const safePort = validatePort(port, 'port');
  const safeDir = comfyDir !== undefined ? validateWindowsPath(comfyDir) : undefined;
  const checkedPatterns = resolveBusyPatterns(busyProcs);
  const quoted = checkedPatterns.map((p) => `'${p}'`).join(', ');
  const psScript = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$listening = [bool](Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort ${safePort} -State Listen)`,
    `$pats = @(${quoted})`,
    "$busy = @(Get-Process | Where-Object { $n = $_.ProcessName; $pats | Where-Object { $n -like $_ } } | Select-Object -ExpandProperty ProcessName -Unique | Sort-Object)",
    'ConvertTo-Json -InputObject @{ listening = $listening; port = ' + safePort + '; activeBusyProcesses = @($busy) } -Compress',
  ].join('; ');
  const { encodedCommand, sshArgs } = buildSshPsArgs(safeHost, psScript);

  if (dryRun) {
    return {
      ok: true,
      action: 'status',
      dryRun: true,
      host: safeHost,
      port: safePort,
      ...(safeDir ? { comfyDir: safeDir } : {}),
      checkedPatterns,
      encodedCommand,
      sshArgs,
    };
  }

  const stdout = execFileImpl('ssh', sshArgs, { shell: false, timeout: 30_000, encoding: 'utf8' });
  const parsed = parseSafeJson(String(stdout ?? '{}').trim() || '{}', 'remote comfy status');
  return {
    ok: true,
    action: 'status',
    dryRun: false,
    host: safeHost,
    port: safePort,
    listening: Boolean(parsed.listening),
    activeBusyProcesses: Array.isArray(parsed.activeBusyProcesses) ? parsed.activeBusyProcesses : [],
    checkedPatterns,
  };
}

/**
 * Start remote ComfyUI bound strictly to `127.0.0.1:<port>` with `--lowvram --disable-auto-launch`
 * after enforcing the `checkRemoteGpuBusy` pre-flight guard.
 */
export function remoteComfyUp({
  host,
  port = 8188,
  comfyDir = 'C:\\ComfyUI',
  busyProcs,
  dryRun = false,
  execFileImpl = runExecFile,
  checkGpuBusyImpl = checkRemoteGpuBusy,
} = {}) {
  const safeHost = validateSshHost(host);
  const safePort = validatePort(port, 'port');
  const safeDir = validateWindowsPath(comfyDir);
  const checkedPatterns = resolveBusyPatterns(busyProcs);

  const gpuCheck = checkGpuBusyImpl({
    host: safeHost,
    extraBusyProcesses: checkedPatterns,
    execFileImpl,
    dryRun,
  });
  if (gpuCheck.busy) {
    const err = new Pilot2DError(
      `REMOTE_GPU_BUSY: Refusing to start ComfyUI on "${safeHost}" while active processes are running: ${gpuCheck.activeProcesses.join(', ')}`,
      1,
      'REMOTE_GPU_BUSY',
    );
    err.activeProcesses = gpuCheck.activeProcesses;
    throw err;
  }

  const launchArgs = [
    '--listen', '127.0.0.1',
    '--port', String(safePort),
    '--lowvram',
    '--disable-auto-launch',
  ];
  const launchArgStr = launchArgs.join(' ');
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    `$dir = '${safeDir}'`,
    "$pyEmbed = Join-Path $dir 'python_embeded\\python.exe'",
    "$mainEmbed = Join-Path $dir 'ComfyUI\\main.py'",
    "$pyVenv = Join-Path $dir 'venv\\Scripts\\python.exe'",
    "$mainRoot = Join-Path $dir 'main.py'",
    "$pyRoot = Join-Path $dir 'python.exe'",
    `if ((Test-Path -LiteralPath $pyEmbed) -and (Test-Path -LiteralPath $mainEmbed)) { $cmd = ('"{0}" -s "{1}" ${launchArgStr}' -f $pyEmbed, $mainEmbed) } elseif ((Test-Path -LiteralPath $pyVenv) -and (Test-Path -LiteralPath $mainRoot)) { $cmd = ('"{0}" "{1}" ${launchArgStr}' -f $pyVenv, $mainRoot) } elseif ((Test-Path -LiteralPath $pyRoot) -and (Test-Path -LiteralPath $mainRoot)) { $cmd = ('"{0}" "{1}" ${launchArgStr}' -f $pyRoot, $mainRoot) } else { throw "ComfyUI Python/main.py layout not found under $dir" }`,
    "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = $dir }",
    'ConvertTo-Json -InputObject @{ returnValue = $r.ReturnValue; processId = $r.ProcessId; port = ' + safePort + ' } -Compress',
  ].join('; ');
  const { encodedCommand, sshArgs } = buildSshPsArgs(safeHost, psScript);

  if (dryRun) {
    return {
      ok: true,
      action: 'up',
      dryRun: true,
      host: safeHost,
      port: safePort,
      comfyDir: safeDir,
      launchArgs,
      gpuCheck,
      encodedCommand,
      sshArgs,
      tunnelPreview: [
        ...SSH_KEEPALIVE_ARGS,
        '-N',
        '-L',
        `127.0.0.1:${safePort}:127.0.0.1:${safePort}`,
        safeHost,
      ],
    };
  }

  const stdout = execFileImpl('ssh', sshArgs, { shell: false, timeout: 30_000, encoding: 'utf8' });
  const parsed = parseSafeJson(String(stdout ?? '{}').trim() || '{}', 'remote comfy up');
  if (parsed.returnValue !== 0) {
    throw new Pilot2DError(
      `Remote ComfyUI launch failed on "${safeHost}" (Win32_Process ReturnValue=${parsed.returnValue})`,
      1,
      'REMOTE_LAUNCH_FAILED',
    );
  }
  return {
    ok: true,
    action: 'up',
    dryRun: false,
    host: safeHost,
    port: safePort,
    comfyDir: safeDir,
    processId: parsed.processId ?? null,
    launchArgs,
  };
}

/**
 * Stop remote ComfyUI listening on `127.0.0.1:<port>`.
 */
export function remoteComfyDown({
  host,
  port = 8188,
  comfyDir,
  dryRun = false,
  execFileImpl = runExecFile,
} = {}) {
  const safeHost = validateSshHost(host);
  const safePort = validatePort(port, 'port');
  const safeDir = comfyDir !== undefined ? validateWindowsPath(comfyDir) : undefined;
  const psScript = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$conns = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort ${safePort} -State Listen`,
    '$stopped = @()',
    'foreach ($c in $conns) { $p = Get-Process -Id $c.OwningProcess; if ($p -and $p.ProcessName -like "python*") { Stop-Process -Id $p.Id -Force; $stopped += $p.Id } }',
    'ConvertTo-Json -InputObject @{ port = ' + safePort + '; stoppedPids = @($stopped) } -Compress',
  ].join('; ');
  const { encodedCommand, sshArgs } = buildSshPsArgs(safeHost, psScript);

  if (dryRun) {
    return {
      ok: true,
      action: 'down',
      dryRun: true,
      host: safeHost,
      port: safePort,
      ...(safeDir ? { comfyDir: safeDir } : {}),
      encodedCommand,
      sshArgs,
    };
  }

  const stdout = execFileImpl('ssh', sshArgs, { shell: false, timeout: 30_000, encoding: 'utf8' });
  const parsed = parseSafeJson(String(stdout ?? '{}').trim() || '{}', 'remote comfy down');
  return {
    ok: true,
    action: 'down',
    dryRun: false,
    host: safeHost,
    port: safePort,
    stoppedPids: Array.isArray(parsed.stoppedPids) ? parsed.stoppedPids : [],
  };
}
