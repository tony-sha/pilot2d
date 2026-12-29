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
  ALLOWED_VM_BACKENDS,
  ALLOWED_VM_RENDERING_DRIVERS,
  buildLimaConfigYaml,
  buildLinuxVmRunnerPython,
  buildTarBuffer,
  DEFAULT_VM_GODOT_BIN,
  DEFAULT_VM_NAME,
  DEFAULT_VM_WORK_ROOT,
  parseTarBuffer,
  probeLinuxVmSummarySync,
  validateVerifyBackend,
  validateVmName,
  validateVmRenderingDriver,
  verifyGodot4LinuxVm,
  vmDown,
  vmSetup,
  vmStatus,
  vmUp,
} from '../src/index.mjs';
import {
  buildProvisionShellScript,
  DEFAULT_VM_GODOT_URL,
} from '../src/drivers/godot4-linux-vm.mjs';
import { validateTelemetry } from '../src/schema/telemetry.mjs';
import { evaluateRun } from '../src/gate/evaluate.mjs';
import { composeReport } from '../src/visual/contact-sheet.mjs';
import { scaffoldProject } from '../src/init/scaffold.mjs';
import { createImage, encodePng, fillRect } from '../src/imaging/png.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '../bin/pilot2d.mjs');
const DEMO_DIR = path.resolve(__dirname, '../examples/stylized-noir-demo');
const ART_BIBLE = JSON.parse(fs.readFileSync(path.join(DEMO_DIR, 'art-bible.json'), 'utf8'));
const GATE = JSON.parse(fs.readFileSync(path.join(DEMO_DIR, 'gate.json'), 'utf8'));
const REPLAY = JSON.parse(fs.readFileSync(path.join(DEMO_DIR, 'replay.json'), 'utf8'));
const HOST_HOME_PREFIX = '/Use' + 'rs/';

function runCli(args, envExtra = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.PILOT2D_ALLOW_LOCAL_GUI;
  return spawnSync(process.execPath, [CLI, ...args], {
    shell: false,
    encoding: 'utf8',
    timeout: 240_000,
    env: { ...cleanEnv, ...envExtra },
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeStylizedFrame(variant = 0) {
  const img = createImage(320, 180, [20, 22, 28, 255]);
  fillRect(img, 0, 0, 320, 20, [14, 15, 19, 255]);
  if (variant % 2 === 0) {
    fillRect(img, 112, 36, 64, 72, [235, 228, 214, 255]);
    fillRect(img, 130, 50, 16, 16, [200, 40, 56, 255]);
    fillRect(img, 240, 40, 30, 30, [224, 168, 56, 255]);
    // High-contrast floor_marker ROI patch
    fillRect(img, 60, 134, 80, 18, [235, 228, 214, 255]);
  } else {
    fillRect(img, 40, 36, 140, 110, [200, 195, 180, 255]);
  }
  return img;
}

function makeMockChild({ onStdinEnd, stdoutBuffer = null, stderrText = '', exitCode = 0 }) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};

  if (onStdinEnd) {
    const chunks = [];
    child.stdin.on('data', (c) => chunks.push(Buffer.from(c)));
    child.stdin.on('finish', () => {
      const received = Buffer.concat(chunks);
      onStdinEnd(received);
      queueMicrotask(() => {
        if (stderrText) child.stderr.write(stderrText);
        child.stderr.end();
        if (stdoutBuffer) child.stdout.write(stdoutBuffer);
        child.stdout.end();
        child.emit('close', exitCode);
      });
    });
  } else {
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

test('V2: validateVmName, validateVmRenderingDriver, validateVerifyBackend, and buildLimaConfigYaml enforce strict bounds', () => {
  assert.equal(validateVmName(DEFAULT_VM_NAME), 'pilot2d-verify');
  assert.equal(validateVmName('vm-1'), 'vm-1');
  for (const bad of ['', '../escape', 'BadName', 'a;id', '-leading', 'x'.repeat(33), 'a/b', 'a b']) {
    assert.throws(() => validateVmName(bad), (err) => err.exitCode === 2 && err.code === 'INVALID_VM_NAME');
  }

  assert.deepEqual([...ALLOWED_VM_RENDERING_DRIVERS], ['auto', 'opengl3', 'vulkan']);
  for (const bad of ['d3d12', 'metal', '', 'opengl3;id']) {
    assert.throws(() => validateVmRenderingDriver(bad), (err) => err.exitCode === 2);
  }

  assert.deepEqual([...ALLOWED_VM_BACKENDS], ['auto', 'local', 'linux-vm']);
  for (const bad of ['ssh', 'remote', '']) {
    assert.throws(() => validateVerifyBackend(bad), (err) => err.exitCode === 2);
  }

  const yaml = buildLimaConfigYaml({ cpus: 4, memory: '4GiB', disk: '12GiB' });
  assert.match(yaml, /^vmType: "vz"/m);
  assert.match(yaml, /^arch: "aarch64"/m);
  assert.match(yaml, /^mounts: \[\]/m);
  assert.ok(!yaml.includes(HOST_HOME_PREFIX), 'Lima YAML must never mount host home dir');
  assert.match(yaml, /loadDotSSHPubKeys: false/);
  assert.match(yaml, /forwardAgent: false/);

  assert.throws(() => buildLimaConfigYaml({ cpus: 0 }), (err) => err.exitCode === 2);
  assert.throws(() => buildLimaConfigYaml({ cpus: '4abc' }), (err) => err.exitCode === 2);
  assert.throws(() => buildLimaConfigYaml({ cpus: '4;id' }), (err) => err.exitCode === 2);
  assert.throws(() => buildLimaConfigYaml({ cpus: ' 4' }), (err) => err.exitCode === 2);
  assert.throws(() => buildLimaConfigYaml({ memory: '4GB' }), (err) => err.exitCode === 2);
  assert.throws(() => buildLimaConfigYaml({ imageUrl: 'http://insecure.example/img' }), (err) => err.exitCode === 2);
});

test('P1-1 / P2-1 regression: vmSetup rejects shell-injection godotUrl and passes safe URL positionally as "$1"', async () => {
  const hostileUrls = [
    'https://example.com/$(id)/godot.zip',
    'https://example.com/`id`/godot.zip',
    'https://example.com/a;id',
    'https://example.com/a&id',
    'https://example.com/a|id',
    "https://example.com/a'b",
    'https://example.com/a"b',
    'https://example.com/a b',
    'https://example.com/a\\b',
    'https://example.com/' + 'a'.repeat(520),
  ];
  for (const bad of hostileUrls) {
    await assert.rejects(
      () => vmSetup({ name: 'pilot2d-verify', godotUrl: bad, dryRun: true }),
      (err) => err.exitCode === 2 && err.code === 'USAGE_ERROR',
      `Expected exit 2 USAGE_ERROR for hostile godotUrl: ${bad}`,
    );
    assert.throws(
      () => buildLimaConfigYaml({ imageUrl: bad }),
      (err) => err.exitCode === 2 && err.code === 'USAGE_ERROR',
      `Expected exit 2 USAGE_ERROR for hostile imageUrl: ${bad}`,
    );
  }

  // Provision script strictly uses "$1" without interpolating any URL and installs CJK fonts
  const prov = buildProvisionShellScript({ expectHostZip: false });
  assert.ok(prov.includes('curl -fsSL --retry 3 "$1" -o "$TMP_ZIP"'));
  assert.ok(!prov.includes('github.com/godotengine/godot'));
  assert.ok(prov.includes('fonts-noto-cjk'));
  assert.ok(prov.includes('fontconfig'));
  assert.ok(prov.includes('fc-cache -f'));
  assert.ok(prov.includes('fc-list :lang=zh'));

  // Dry-run command passes godotUrl strictly after `--`
  const dry = await vmSetup({ name: 'pilot2d-verify', godotUrl: DEFAULT_VM_GODOT_URL, dryRun: true });
  const shellCmd = dry.commands[1];
  const sepIdx = shellCmd.indexOf('--');
  assert.ok(sepIdx > 0);
  const bashArgs = shellCmd.slice(sepIdx + 1);
  assert.deepEqual(bashArgs, ['bash', '-eu', '-s', '--', DEFAULT_VM_GODOT_URL]);

  // Live-mocked vmSetup verifies spawn receives godotUrl strictly as positional argv after `--`
  const captured = [];
  const setupRes = await vmSetup({
    name: 'pilot2d-verify',
    godotUrl: DEFAULT_VM_GODOT_URL,
    execFileImpl: () => JSON.stringify({ name: 'pilot2d-verify', status: 'Running' }),
    spawnImpl: (_bin, args) => {
      const idx = args.indexOf('--');
      const cmd = args.slice(idx + 1);
      captured.push(cmd);
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      const stdinChunks = [];
      child.stdin.on('data', (c) => stdinChunks.push(Buffer.from(c)));
      child.stdin.on('finish', () => {
        const stdinText = Buffer.concat(stdinChunks).toString('utf8');
        if (cmd[0] === 'bash' && cmd[1] === '-eu') {
          assert.ok(!stdinText.includes(DEFAULT_VM_GODOT_URL), 'godotUrl must NOT be interpolated into bash stdin');
          assert.ok(stdinText.includes('"$1"'));
        }
        queueMicrotask(() => {
          if (cmd[0] === 'python3') {
            child.stdout.write(JSON.stringify({
              godotFound: true,
              godotBin: DEFAULT_VM_GODOT_BIN,
              godotVersion: '4.8.stable.official.6b1d9928d',
              xvfbFound: true,
              tarFound: true,
              hasLlvmPipe: true,
              hasLavapipe: true,
              cjkFontReady: true,
            }));
          }
          child.stdout.end();
          child.stderr.end();
          child.emit('close', 0);
        });
      });
      return child;
    },
  });
  const provCall = captured.find((c) => c[0] === 'bash' && c[1] === '-eu');
  assert.deepEqual(provCall, ['bash', '-eu', '-s', '--', DEFAULT_VM_GODOT_URL]);
  assert.equal(setupRes.cjkFontReady, true);
});

test('V3: static Python3 VM runner passes py_compile and enforces containment/safety invariants', () => {
  const py = buildLinuxVmRunnerPython();
  const tmp = makeTempDir('pilot2d-pycheck-');
  try {
    const pyFile = path.join(tmp, 'runner.py');
    fs.writeFileSync(pyFile, py, 'utf8');
    const res = spawnSync('python3', ['-m', 'py_compile', pyFile], { shell: false, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  assert.ok(py.includes('shell=False'));
  assert.ok(py.includes('os.path.realpath'));
  assert.ok(py.includes('PROTECTED_ROOT_SEGS = {".godot", ".pilot2d-run", ".git", "node_modules"}'));
  assert.ok(py.includes('import-pending.flag'));
  assert.ok(py.includes('global_script_class_cache.cfg'));
  assert.ok(py.includes('"--import"'));
  assert.ok(py.includes('"--quit"'));
  assert.ok(py.includes('wrote_override'));
  assert.ok(py.includes('os.killpg'));
  assert.ok(py.includes('xvfb-run'));
  assert.ok(py.includes('sync-manifest.next.json'));
  assert.ok(py.includes('run-manifest.json'));
  assert.ok(py.indexOf('"--import"') < py.indexOf('preflight.gd'), '--import must run BEFORE preflight.gd');
  assert.ok(py.includes('if import_ok and run_result["phase"] not in ("preflight", "import")'));
  assert.ok(!py.includes(HOST_HOME_PREFIX));
  assert.equal(DEFAULT_VM_WORK_ROOT, '/var/tmp/pilot2d-work');
  assert.equal(DEFAULT_VM_GODOT_BIN, '/opt/pilot2d/godot/godot');
});

test('V2: CLI vm dry-run, verify --backend linux-vm dry-run, and hostile/conflicting flags exit cleanly', () => {
  for (const sub of ['status', 'setup', 'up', 'down']) {
    const r = runCli(['vm', sub, '--dry-run', '--json']);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const body = JSON.parse(r.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.dryRun, true);
    assert.equal(body.action, sub);
    if (sub === 'setup') {
      assert.deepEqual(body.mounts, []);
      assert.match(body.yaml, /^mounts: \[\]/m);
    }
  }

  const tmp = makeTempDir('pilot2d-vm-dry-');
  try {
    const proj = path.join(tmp, 'demo');
    scaffoldProject({ targetDir: proj, template: 'godot4-2d' });
    const replay = path.join(proj, 'pilot2d/demo-replay.json');
    const gate = path.join(proj, 'pilot2d/demo-gate.json');
    const art = path.join(proj, 'pilot2d/demo-art-bible.json');
    const out = path.join(tmp, 'out');

    const dry = runCli([
      'verify', '--project', proj, '--script', replay, '--gate', gate, '--art-bible', art,
      '--out', out, '--driver', 'godot4', '--backend', 'linux-vm', '--dry-run', '--json',
    ]);
    assert.equal(dry.status, 0, dry.stderr || dry.stdout);
    const dJson = JSON.parse(dry.stdout);
    assert.equal(dJson.mode, 'linux-vm-xvfb');
    assert.equal(dJson.softwareRenderer, true);
    assert.ok(dJson.syncPlan.filesToUpload > 0);
    assert.ok(!JSON.stringify(dJson).includes(HOST_HOME_PREFIX));

    const conflictCases = [
      ['--host', 'win-host', '--backend', 'linux-vm'],
      ['--preflight-only', '--backend', 'linux-vm'],
      ['--backend', 'linux-vm', '--driver', 'unity'],
      ['--backend', 'linux-vm', '--vm-name', '../bad'],
      ['--backend', 'linux-vm', '--vm-rendering-driver', 'd3d12'],
      ['--backend', 'bogus'],
      ['--host', 'win-host', '--vm-auto-stop'],
    ];
    for (const extra of conflictCases) {
      const args = [
        'verify', '--project', proj, '--script', replay, '--gate', gate,
        '--out', out, '--dry-run', '--json', ...extra,
      ];
      const bad = runCli(args);
      assert.equal(bad.status, 2, `Expected exit 2 for ${extra.join(' ')}, got ${bad.status}: ${bad.stdout}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V4: telemetry schema, softwareRenderer FPS advisory vs --strict-fps hard fail, and XSS-safe SW-XVFB banner', () => {
  const tmp = makeTempDir('pilot2d-sw-eval-');
  try {
    const framesDir = path.join(tmp, 'frames');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(framesDir, { recursive: true });
    fs.writeFileSync(path.join(framesDir, '01.png'), encodePng(makeStylizedFrame(0)));
    fs.writeFileSync(path.join(framesDir, '02.png'), encodePng(makeStylizedFrame(0)));
    fs.writeFileSync(path.join(framesDir, '03.png'), encodePng(makeStylizedFrame(1)));

    const baseTel = {
      $schema: 'pilot2d://schemas/telemetry/v1',
      runner: 'godot4',
      engineVersion: 'godot-4.8.stable.official',
      seed: 1001,
      resolution: [320, 180],
      fixedFps: 60,
      startupMs: 9500, // exceeds 3000ms
      runtimeErrors: 0,
      warnings: 0,
      avgFps: 18.5, // below 55
      onePercentLowFps: 9.2, // below 45
      maxDrawCalls: 40,
      checkpoints: [
        { id: 'cp1_title', frameFile: '01.png', frameIndex: 12, avgFps: 20, drawCalls: 12, errors: 0 },
        { id: 'cp2_hallway_a', frameFile: '02.png', frameIndex: 30, avgFps: 18, drawCalls: 25, errors: 0 },
        { id: 'cp3_hallway_b', frameFile: '03.png', frameIndex: 54, avgFps: 17, drawCalls: 24, errors: 0 },
      ],
      remote: {
        mode: 'linux-vm-xvfb',
        hostAlias: 'pilot2d-verify',
        gpuName: 'llvmpipe <script>alert(1)</script>',
        renderingDriver: 'opengl3',
        softwareRenderer: true,
        syncMode: 'delta',
        filesUploaded: 10,
        filesDeleted: 0,
        bytesTransferred: 12345,
        syncMs: 120,
        remoteRunMs: 4500,
        pullMs: 90,
      },
    };
    assert.equal(validateTelemetry(baseTel).ok, true);
    assert.equal(validateTelemetry({ ...baseTel, remote: { ...baseTel.remote, softwareRenderer: 'yes' } }).ok, false);
    assert.equal(validateTelemetry({ ...baseTel, remote: { ...baseTel.remote, mode: 'unknown' } }).ok, false);

    // Default softwareRenderer mode: timing misses become advisories, ok remains true, honest metrics preserved
    const advRes = evaluateRun({ telemetry: baseTel, gate: GATE, artBible: ART_BIBLE, replay: REPLAY, framesDir });
    assert.equal(advRes.ok, true, JSON.stringify(advRes.failures));
    assert.equal(advRes.advisories.length, 3);
    assert.deepEqual(
      advRes.advisories.map((a) => a.metric).sort(),
      ['maxStartupMs', 'min1PctLowFps', 'minAvgFps'],
    );
    assert.equal(advRes.advisories[0].status, 'advisory-software-renderer');
    assert.equal(baseTel.avgFps, 18.5);
    assert.equal(baseTel.startupMs, 9500);

    // strictFps: true turns timing misses back into hard failures
    const strictRes = evaluateRun({
      telemetry: baseTel, gate: GATE, artBible: ART_BIBLE, replay: REPLAY, framesDir, strictFps: true,
    });
    assert.equal(strictRes.ok, false);
    assert.equal(strictRes.advisories.length, 0);
    assert.ok(strictRes.failures.length >= 3);

    // Draw-call and runtime error breaches remain 100% hard blocking under softwareRenderer
    const badDraw = { ...baseTel, maxDrawCalls: 999 };
    const drawRes = evaluateRun({ telemetry: badDraw, gate: GATE, artBible: ART_BIBLE, replay: REPLAY, framesDir });
    assert.equal(drawRes.ok, false);
    assert.ok(drawRes.failures.some((f) => /draw calls/i.test(f)));

    // Unauthorized green chroma remains 100% hard blocking under softwareRenderer
    const green = createImage(320, 180, [20, 22, 28, 255]);
    fillRect(green, 0, 0, 160, 160, [10, 230, 50, 255]);
    fs.writeFileSync(path.join(framesDir, '02.png'), encodePng(green));
    const greenRes = evaluateRun({ telemetry: baseTel, gate: GATE, artBible: ART_BIBLE, replay: REPLAY, framesDir });
    assert.equal(greenRes.ok, false);
    assert.ok(greenRes.failures.some((f) => /unauthorized chroma|palette compliance/i.test(f)));

    // Compose renders escaped SW-XVFB badge and advisory banner with CSP and zero <script>
    fs.writeFileSync(path.join(framesDir, '02.png'), encodePng(makeStylizedFrame(0)));
    const composed = composeReport({ telemetry: baseTel, framesDir, outDir, gateResult: advRes, replay: REPLAY });
    assert.equal(composed.ok, true);
    const svg = fs.readFileSync(path.join(outDir, 'contact-sheet.svg'), 'utf8');
    const html = fs.readFileSync(path.join(outDir, 'report.html'), 'utf8');
    assert.ok(svg.includes('SW-XVFB'));
    assert.ok(html.includes('SW-XVFB'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.doesNotMatch(html, /<script/i);
    assert.ok(html.includes(`content="default-src 'none'; img-src data:; style-src 'unsafe-inline';"`));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V3: mock-Lima verifyGodot4LinuxVm handles delta sync #2 (0 uploads), auto-stop, missing VM, and adversarial tar pull', async () => {
  const tmp = makeTempDir('pilot2d-mock-vm-');
  try {
    const proj = path.join(tmp, 'proj');
    scaffoldProject({ targetDir: proj, template: 'godot4-2d' });
    const replay = JSON.parse(fs.readFileSync(path.join(proj, 'pilot2d/demo-replay.json'), 'utf8'));
    const gate = JSON.parse(fs.readFileSync(path.join(proj, 'pilot2d/demo-gate.json'), 'utf8'));
    const artBible = JSON.parse(fs.readFileSync(path.join(proj, 'pilot2d/demo-art-bible.json'), 'utf8'));
    const out = path.join(tmp, 'out');

    // Missing VM fails closed with LINUX_VM_NOT_FOUND
    await assert.rejects(
      () => verifyGodot4LinuxVm({
        projectDir: proj, replay, gate, artBible, outDir: out,
        execFileImpl: () => JSON.stringify([]),
      }),
      (err) => err.exitCode === 2 && err.code === 'LINUX_VM_NOT_FOUND',
    );

    // Doctor summary stays read-only & handles missing limactl
    const docMissing = probeLinuxVmSummarySync({
      execFileImpl: () => { const e = new Error('enoent'); e.code = 'ENOENT'; throw e; },
    });
    assert.equal(docMissing.limactlFound, false);
    assert.equal(docMissing.status, 'LimactlMissing');

    // Mock full lifecycle with 2 runs proving delta sync uploads 0 files on run #2
    let lastManifest = null;
    const stopCalls = [];
    const uploadedCounts = [];
    const execFileImpl = (_bin, args) => {
      if (args[0] === 'list') {
        return JSON.stringify({ name: 'pilot2d-verify', status: 'Running', vmType: 'vz', arch: 'aarch64' });
      }
      if (args[0] === 'stop') {
        stopCalls.push(args[1]);
        return '';
      }
      return '';
    };

    const makeSpawnImpl = (pulledTarBuilder) => (_bin, args) => {
      const cmdIdx = args.indexOf('--');
      const remoteCmd = args.slice(cmdIdx + 1);
      if (remoteCmd[0] === 'python3' && !remoteCmd[1].startsWith('/')) {
        // Probe or runner
        return makeMockChild({
          onStdinEnd: (buf) => {
            const text = buf.toString('utf8');
            if (text.includes('def build_mesa_env')) return;
          },
          stdoutBuffer: Buffer.from(
            JSON.stringify(
              remoteCmd.length === 3 && remoteCmd[2].includes('/var/tmp/pilot2d-work/')
                ? {
                    godotFound: true,
                    godotBin: DEFAULT_VM_GODOT_BIN,
                    godotVersion: '4.8.stable.official.6b1d9928d',
                    xvfbFound: true,
                    tarFound: true,
                    hasLlvmPipe: true,
                    hasLavapipe: true,
                    hasGodotImported: Boolean(lastManifest),
                    importPending: false,
                    syncManifest: lastManifest,
                  }
                : { ok: true, phase: 'done' },
            ),
          ),
        });
      }
      if (remoteCmd[0] === 'mkdir') {
        return makeMockChild({ onStdinEnd: () => {} });
      }
      if (remoteCmd[0] === 'tar' && remoteCmd[1] === '-xf') {
        return makeMockChild({
          onStdinEnd: (buf) => {
            const entries = parseTarBuffer(buf);
            const projEntries = entries.filter((e) => !e.name.startsWith('.pilot2d-run/'));
            uploadedCounts.push(projEntries.length);
            const nextEntry = entries.find((e) => e.name === '.pilot2d-run/sync-manifest.next.json');
            if (nextEntry) {
              lastManifest = JSON.parse(nextEntry.data.toString('utf8'));
            }
          },
        });
      }
      if (remoteCmd[0] === 'tar' && remoteCmd[1] === '-cf') {
        return makeMockChild({ stdoutBuffer: pulledTarBuilder() });
      }
      return makeMockChild({});
    };

    // Wait: both probe and runner start with ['python3', '-', workDir]! Distinguish by stdin content:
    const makeSmartSpawn = (pulledTarBuilder) => (_bin, args) => {
      const cmdIdx = args.indexOf('--');
      const remoteCmd = args.slice(cmdIdx + 1);
      if (remoteCmd[0] === 'python3') {
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        const bufChunks = [];
        child.stdin.on('data', (c) => bufChunks.push(Buffer.from(c)));
        child.stdin.on('finish', () => {
          const text = Buffer.concat(bufChunks).toString('utf8');
          const isRunner = text.includes('def build_mesa_env');
          const outJson = isRunner
            ? { ok: true, phase: 'done', renderingDriver: 'opengl3', gpuName: 'llvmpipe' }
            : {
                godotFound: true,
                godotBin: DEFAULT_VM_GODOT_BIN,
                godotVersion: '4.8.stable.official.6b1d9928d',
                xvfbFound: true,
                tarFound: true,
                hasLlvmPipe: true,
                hasLavapipe: true,
                hasGodotImported: Boolean(lastManifest),
                importPending: false,
                syncManifest: lastManifest,
              };
          queueMicrotask(() => {
            child.stdout.write(JSON.stringify(outJson));
            child.stdout.end();
            child.stderr.end();
            child.emit('close', 0);
          });
        });
        return child;
      }
      return makeSpawnImpl(pulledTarBuilder)(_bin, args);
    };

    const makeGoodPullTar = () => {
      const entries = [];
      const goodFrame = encodePng(makeStylizedFrame(0));
      const shiftedFrame = encodePng(makeStylizedFrame(1));
      const cpByFrame = new Map();
      for (const cp of replay.checkpoints) {
        if (!cpByFrame.has(cp.capture)) {
          const isShifted = Boolean(cp.continueFrom || cp.assert?.frameDiffFrom);
          cpByFrame.set(cp.capture, isShifted ? shiftedFrame : goodFrame);
          entries.push({ name: cp.capture, data: cpByFrame.get(cp.capture) });
        }
      }
      const sessionTel = {
        engineVersion: 'godot-4.8.stable.official',
        renderingDriver: 'opengl3',
        renderingMethod: 'gl_compatibility',
        startupMs: 4200,
        runtimeErrors: 0,
        avgFps: 14,
        onePercentLowFps: 8,
        maxDrawCalls: 30,
        checkpoints: replay.checkpoints.map((cp, i) => ({
          id: cp.id,
          frameFile: cp.capture,
          frameIndex: i + 10,
          avgFps: 14,
          drawCalls: 20,
          errors: 0,
          ...(cp.roiCheck ? { rois: cp.roiCheck } : {}),
        })),
      };
      entries.push({ name: 'session-telemetry-0.json', data: Buffer.from(JSON.stringify(sessionTel)) });
      entries.push({
        name: 'remote-run-result.json',
        data: Buffer.from(JSON.stringify({
          ok: true,
          phase: 'done',
          gpuName: 'llvmpipe (LLVM 19.1, 128 bits)',
          sessions: [{ index: 0, exitCode: 0, timedOut: false, stdout: '', stderr: '', telemetryFile: 'session-telemetry-0.json' }],
        })),
      });
      return buildTarBuffer(entries);
    };

    const run1 = await verifyGodot4LinuxVm({
      projectDir: proj, replay, gate, artBible, outDir: out,
      vmAutoStop: true,
      execFileImpl,
      spawnImpl: makeSmartSpawn(makeGoodPullTar),
    });
    assert.equal(run1.exitCode, 0, JSON.stringify(run1.failures));
    assert.equal(run1.remote.mode, 'linux-vm-xvfb');
    assert.equal(run1.remote.softwareRenderer, true);
    assert.ok(uploadedCounts[0] > 0);
    assert.deepEqual(stopCalls, ['pilot2d-verify']);
    assert.ok(!JSON.stringify(run1.telemetry).includes(HOST_HOME_PREFIX));

    const run2 = await verifyGodot4LinuxVm({
      projectDir: proj, replay, gate, artBible, outDir: out,
      execFileImpl,
      spawnImpl: makeSmartSpawn(makeGoodPullTar),
    });
    assert.equal(run2.exitCode, 0, JSON.stringify(run2.failures));
    assert.equal(uploadedCounts[1], 0, 'Delta sync #2 must upload 0 unchanged files');

    // Adversarial tar pulls rejected fail-closed
    const badTars = [
      () => buildTarBuffer([{ name: '../escape.png', data: Buffer.from('x') }]),
      () => buildTarBuffer([{ name: 'link.png', type: 'symlink', linkname: '/etc/passwd' }]),
      () => buildTarBuffer([{ name: 'payload.exe', data: Buffer.from('MZ') }]),
      () => {
        const pathVal = '../ütf8-escape.png';
        const recBody = ` path=${pathVal}\n`;
        let len = Buffer.byteLength(recBody, 'utf8') + 2;
        while (`${len}${recBody}`.length !== len && Buffer.byteLength(`${len}${recBody}`, 'utf8') !== len) {
          len = Buffer.byteLength(`${len}${recBody}`, 'utf8');
        }
        const paxData = Buffer.from(`${len}${recBody}`, 'utf8');
        return buildTarBuffer([
          { name: 'PaxHeaders/x', type: 'pax', data: paxData },
          { name: 'safe.png', data: Buffer.from('x') },
        ]);
      },
    ];
    for (const makeBad of badTars) {
      await assert.rejects(
        () => verifyGodot4LinuxVm({
          projectDir: proj, replay, gate, artBible, outDir: path.join(tmp, 'bad-out'),
          execFileImpl,
          spawnImpl: makeSmartSpawn(makeBad),
        }),
        (err) => err.exitCode === 2,
      );
    }

    // Also sanity-check vmStatus/vmUp/vmDown dry-run and non-running paths
    const stStopped = await vmStatus({ name: 'pilot2d-verify', execFileImpl: () => JSON.stringify({ name: 'pilot2d-verify', status: 'Stopped' }) });
    assert.equal(stStopped.ok, true);
    assert.equal(stStopped.running, false);
    assert.equal(stStopped.status, 'Stopped');
    assert.equal(stStopped.cjkFontReady, null);

    const stRunning = await vmStatus({
      name: 'pilot2d-verify',
      execFileImpl: () => JSON.stringify({ name: 'pilot2d-verify', status: 'Running' }),
      spawnImpl: () => makeMockChild({
        onStdinEnd: () => {},
        stdoutBuffer: Buffer.from(JSON.stringify({
          godotFound: true,
          godotBin: DEFAULT_VM_GODOT_BIN,
          godotVersion: '4.8.stable.official.6b1d9928d',
          xvfbFound: true,
          tarFound: true,
          hasLlvmPipe: true,
          hasLavapipe: true,
          cjkFontReady: true,
        })),
      }),
    });
    assert.equal(stRunning.ok, true);
    assert.equal(stRunning.running, true);
    assert.equal(stRunning.status, 'Running');
    assert.equal(stRunning.cjkFontReady, true);

    const stMissing = await vmStatus({ name: 'pilot2d-verify', execFileImpl: () => JSON.stringify([]) });
    assert.equal(stMissing.ok, false);
    assert.equal(stMissing.running, false);
    assert.equal(stMissing.status, 'Missing');

    const stNoLima = await vmStatus({
      name: 'pilot2d-verify',
      execFileImpl: () => { const e = new Error('enoent'); e.code = 'ENOENT'; throw e; },
    });
    assert.equal(stNoLima.ok, false);
    assert.equal(stNoLima.running, false);
    assert.equal(stNoLima.status, 'LimactlMissing');

    const stBroken = await vmStatus({ name: 'pilot2d-verify', execFileImpl: () => JSON.stringify({ name: 'pilot2d-verify', status: 'Broken' }) });
    assert.equal(stBroken.ok, false);
    assert.equal(stBroken.running, false);
    assert.equal(stBroken.status, 'Broken');

    assert.equal(vmUp({ name: 'pilot2d-verify', execFileImpl: () => JSON.stringify({ name: 'pilot2d-verify', status: 'Running' }) }).alreadyRunning, true);
    assert.equal(vmDown({ name: 'pilot2d-verify', execFileImpl: () => JSON.stringify({ name: 'pilot2d-verify', status: 'Stopped' }) }).alreadyStopped, true);
    assert.equal((await vmSetup({ name: 'pilot2d-verify', dryRun: true })).mounts.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Live Lima ARM64 VM E2E Tests (gated behind PILOT2D_TEST_LINUX_VM=1)
// ---------------------------------------------------------------------------

const LIVE_VM = process.env.PILOT2D_TEST_LINUX_VM === '1';

test('V5 (LIVE): full 6-checkpoint godot4 --backend linux-vm --video + delta sync #2 (0 uploads)', { skip: !LIVE_VM }, () => {
  const tmp = makeTempDir('pilot2d-live-vm-pos-');
  try {
    const proj = path.join(tmp, 'demo-stage');
    scaffoldProject({ targetDir: proj, template: 'godot4-2d' });
    const replay = path.join(proj, 'pilot2d/demo-replay.json');
    const gate = path.join(proj, 'pilot2d/demo-gate.json');
    const art = path.join(proj, 'pilot2d/demo-art-bible.json');
    const out1 = path.join(tmp, 'out1');
    const out2 = path.join(tmp, 'out2');

    const r1 = runCli([
      'verify', '--project', proj, '--script', replay, '--gate', gate, '--art-bible', art,
      '--out', out1, '--driver', 'godot4', '--backend', 'linux-vm', '--video', '--json',
    ]);
    assert.equal(r1.status, 0, r1.stderr || r1.stdout);
    const j1 = JSON.parse(r1.stdout);
    assert.equal(j1.ok, true);
    assert.equal(j1.mode, 'linux-vm-xvfb');
    assert.equal(j1.remote.softwareRenderer, true);
    assert.equal(j1.telemetry.checkpoints.length, 6);
    assert.ok(!JSON.stringify(j1.telemetry).includes(HOST_HOME_PREFIX));
    assert.ok(fs.existsSync(path.join(out1, 'contact-sheet.png')));
    assert.ok(fs.existsSync(path.join(out1, 'report.html')));
    assert.ok(fs.existsSync(path.join(out1, 'replay.mp4')));

    const html = fs.readFileSync(path.join(out1, 'report.html'), 'utf8');
    assert.ok(html.includes('SW-XVFB'));
    assert.doesNotMatch(html, /<script/i);

    const ff = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'default=nw=1:nk=1', path.join(out1, 'replay.mp4')], { encoding: 'utf8' });
    assert.equal(ff.status, 0);
    assert.match(ff.stdout, /h264/);

    // Delta sync #2 uploads 0 unchanged files
    const r2 = runCli([
      'verify', '--project', proj, '--script', replay, '--gate', gate, '--art-bible', art,
      '--out', out2, '--driver', 'godot4', '--backend', 'linux-vm', '--json',
    ]);
    assert.equal(r2.status, 0, r2.stderr || r2.stdout);
    const j2 = JSON.parse(r2.stdout);
    assert.equal(j2.remote.filesUploaded, 0, `Expected 0 filesUploaded on delta #2, got ${j2.remote.filesUploaded}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('V6 (LIVE): negative syntax error, push_error, and unauthorized green chroma ALL fail closed (exit 1)', { skip: !LIVE_VM }, () => {
  const tmp = makeTempDir('pilot2d-live-vm-neg-');
  try {
    const proj1 = path.join(tmp, 'neg-syntax');
    scaffoldProject({ targetDir: proj1, template: 'godot4-2d' });
    fs.writeFileSync(path.join(proj1, 'scripts/broken.gd'), 'extends Node\nfunc bad( -> void:\n\tpass\n', 'utf8');
    const r1 = runCli([
      'verify', '--project', proj1,
      '--script', path.join(proj1, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj1, 'pilot2d/demo-gate.json'),
      '--out', path.join(tmp, 'out-syntax'),
      '--driver', 'godot4', '--backend', 'linux-vm', '--json',
    ]);
    assert.equal(r1.status, 1, r1.stdout);
    assert.equal(JSON.parse(r1.stdout).phase, 'preflight');

    const proj2 = path.join(tmp, 'neg-runtime');
    scaffoldProject({ targetDir: proj2, template: 'godot4-2d' });
    const stageGdPath = path.join(proj2, 'scripts/demo_stage.gd');
    const stageGd = fs.readFileSync(stageGdPath, 'utf8');
    fs.writeFileSync(stageGdPath, stageGd.replace('func _ready() -> void:', 'func _ready() -> void:\n\tpush_error("PILOT2D_NEG_TEST_ERR")'), 'utf8');
    const r2 = runCli([
      'verify', '--project', proj2,
      '--script', path.join(proj2, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj2, 'pilot2d/demo-gate.json'),
      '--out', path.join(tmp, 'out-runtime'),
      '--driver', 'godot4', '--backend', 'linux-vm', '--json',
    ]);
    assert.equal(r2.status, 1, r2.stdout);
    const j2 = JSON.parse(r2.stdout);
    assert.ok(j2.telemetry.runtimeErrors >= 1);

    // Negative 3: unauthorized bright-green frame caught by art-bible palette gate even with softwareRenderer: true
    const proj3 = path.join(tmp, 'neg-green');
    scaffoldProject({ targetDir: proj3, template: 'godot4-2d' });
    const greenStageGd = path.join(proj3, 'scripts/demo_stage.gd');
    const origStage = fs.readFileSync(greenStageGd, 'utf8');
    fs.writeFileSync(
      greenStageGd,
      origStage.replace(
        'func _ready() -> void:',
        'func _ready() -> void:\n\tvar _gl := CanvasLayer.new()\n\t_gl.layer = 99\n\tadd_child(_gl)\n\tvar _g := ColorRect.new()\n\t_g.color = Color(0.05, 0.95, 0.15, 1.0)\n\t_g.size = Vector2(1920, 1080)\n\t_gl.add_child(_g)',
      ),
      'utf8',
    );
    const r3 = runCli([
      'verify', '--project', proj3,
      '--script', path.join(proj3, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj3, 'pilot2d/demo-gate.json'),
      '--art-bible', path.join(proj3, 'pilot2d/demo-art-bible.json'),
      '--out', path.join(tmp, 'out-green'),
      '--driver', 'godot4', '--backend', 'linux-vm', '--json',
    ]);
    assert.equal(r3.status, 1, r3.stdout);
    const j3 = JSON.parse(r3.stdout);
    assert.ok(j3.failures.some((f) => /unauthorized chroma|palette compliance/i.test(f)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1 (LIVE): clean checkout (0 .godot/) with cross-script class_name references passes on first run', { skip: !LIVE_VM }, () => {
  const tmp = makeTempDir('pilot2d-live-vm-classname-');
  try {
    const slug = `classname-clean-${Date.now()}-${process.pid}`;
    const proj = path.join(tmp, slug);
    scaffoldProject({ targetDir: proj, template: 'godot4-2d' });
    assert.equal(fs.existsSync(path.join(proj, '.godot')), false, 'Project must start with zero .godot/');
    fs.writeFileSync(
      path.join(proj, 'scripts/pilot_class_helper.gd'),
      'class_name PilotClassHelper\nextends RefCounted\n\nstatic func greeting() -> String:\n\treturn "ok"\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(proj, 'scripts/pilot_class_consumer.gd'),
      'class_name PilotClassConsumer\nextends Node\n\nstatic func read_greeting() -> String:\n\treturn PilotClassHelper.greeting()\n',
      'utf8',
    );
    const out = path.join(tmp, 'out');
    const r = runCli([
      'verify', '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--art-bible', path.join(proj, 'pilot2d/demo-art-bible.json'),
      '--out', out,
      '--driver', 'godot4', '--backend', 'linux-vm', '--json',
    ]);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const j = JSON.parse(r.stdout);
    assert.equal(j.ok, true);
    assert.equal(j.exitCode, 0);
    assert.equal(j.mode, 'linux-vm-xvfb');
    assert.ok(j.checkedScripts >= 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P3 (CLI): pilot2d vm status exits 1 for Missing VM and 0 for Running', { skip: !LIVE_VM }, () => {
  const miss = runCli(['vm', 'status', '--name', 'pilot2d-nonexistent-check', '--json']);
  assert.equal(miss.status, 1, miss.stdout + miss.stderr);
  const missJson = JSON.parse(miss.stdout);
  assert.equal(missJson.ok, false);
  assert.equal(missJson.running, false);
  assert.equal(missJson.status, 'Missing');

  const runRes = runCli(['vm', 'status', '--json']);
  assert.equal(runRes.status, 0, runRes.stdout + runRes.stderr);
  const runJson = JSON.parse(runRes.stdout);
  assert.equal(runJson.ok, true);
  assert.equal(runJson.running, true);
  assert.equal(runJson.status, 'Running');
  assert.equal(runJson.cjkFontReady, true);
});
