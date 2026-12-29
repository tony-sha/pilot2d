import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import {
  ART_GEN_SPEC_SCHEMA_URI,
  ART_GEN_REPORT_SCHEMA_URI,
  SSH_KEEPALIVE_ARGS,
  validateArtGenSpec,
  validateArtGenReport,
  synthesizeNormalizedMask,
  enforceInpaintPixelLock,
  computeSdxlWorkingResolution,
  buildComfyWorkflowGraph,
  assertSafeComfyEndpoint,
  createComfyClient,
  validateSshHost,
  validateBusyProcPattern,
  validateWindowsPath,
  encodePowerShellUtf16LE,
  checkRemoteGpuBusy,
  openSshTunnel,
  remoteComfyUp,
  runArtGen,
} from '../src/index.mjs';
import { createImage, decodePng, encodePng, fillRect } from '../src/imaging/png.mjs';

const BIN = path.resolve('bin/pilot2d.mjs');
const DEMO_ART_BIBLE = path.resolve('examples/stylized-noir-demo/art-bible.json');

function runCli(args) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
}

function runCliAsync(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += String(c); });
    child.stderr.on('data', (c) => { stderr += String(c); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function makeTmpDir(prefix = 'pilot2d-p1a-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSampleBasePng(filePath, w = 256, h = 256) {
  const img = createImage(w, h, [28, 32, 42, 255]);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      img.data[i] = 24 + ((x * 3 + y) % 90);
      img.data[i + 1] = 30 + ((y * 2) % 80);
      img.data[i + 2] = 44 + ((x + y * 2) % 70);
      img.data[i + 3] = 255;
    }
  }
  fillRect(img, 40, 40, 60, 60, [180, 140, 90, 255]);
  fs.writeFileSync(filePath, encodePng(img));
  return img;
}

function writeSampleStylePng(filePath, w = 64, h = 64) {
  const img = createImage(w, h, [18, 22, 30, 255]);
  fillRect(img, 8, 8, 48, 48, [196, 52, 66, 255]);
  fs.writeFileSync(filePath, encodePng(img));
  return img;
}

/**
 * Start a minimal loopback ComfyUI stub HTTP server for D3 & D4 E2E tests.
 */
function startComfyStubServer({
  mode = 'ok', // 'ok' | 'node-error' | 'timeout'
  pngWidth = 256,
  pngHeight = 256,
  delayMs = 20,
} = {}) {
  const uploads = [];
  const prompts = [];
  let seq = 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = Buffer.concat(chunks);

    if (req.method === 'GET' && url.pathname === '/system_stats') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ system: { os: 'stub' }, devices: [] }));
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/object_info')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ CheckpointLoaderSimple: { input: {} } }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/upload/image') {
      const text = body.toString('latin1');
      const m = text.match(/filename="([^"]+)"/);
      const name = m ? m[1] : `upload_${uploads.length}.png`;
      uploads.push({ name, bytes: body.length });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name, subfolder: '', type: 'input' }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/prompt') {
      seq += 1;
      const parsed = JSON.parse(body.toString('utf8'));
      const promptId = `stub-prompt-${seq}`;
      prompts.push({ promptId, graph: parsed.prompt });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ prompt_id: promptId, number: seq, node_errors: {} }));
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/history/')) {
      const id = decodeURIComponent(url.pathname.slice('/history/'.length));
      if (mode === 'timeout') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }
      if (mode === 'node-error') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          [id]: {
            status: {
              status_str: 'error',
              completed: false,
              messages: [['execution_error', { node_id: '7', node_type: 'KSampler', exception_message: 'Out of memory' }]],
            },
            outputs: {},
          },
        }));
        return;
      }
      await new Promise((r) => setTimeout(r, delayMs));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        [id]: {
          status: { status_str: 'success', completed: true, messages: [] },
          outputs: {
            99: {
              images: [{ filename: `${id}.png`, subfolder: '', type: 'output' }],
            },
          },
        },
      }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/view') {
      const fn = url.searchParams.get('filename') ?? 'out.png';
      const salt = fn.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0);
      const img = createImage(pngWidth, pngHeight, [(salt * 37) & 255, 110, 180, 255]);
      fillRect(img, 0, 0, 32, 32, [255, 0, 255, 255]); // deliberately different corner to test pixel-lock
      fillRect(img, 64, 64, 96, 96, [220, 160, 60, 255]);
      const png = encodePng(img);
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(png.length) });
      res.end(png);
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        endpoint: `http://127.0.0.1:${addr.port}`,
        port: addr.port,
        uploads,
        prompts,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// ============================================================
// D1: ArtGenSpec & ArtGenReport schemas + CLI validation
// ============================================================
test('D1: validateArtGenSpec & validateArtGenReport accept valid inputs and reject violations with JSON Pointer', () => {
  const validStyle = {
    $schema: ART_GEN_SPEC_SCHEMA_URI,
    schemaVersion: 1,
    assetId: 'courtyard_bg',
    mode: 'style-txt2img',
    prompt: 'moody engraved courtyard in mist, dramatic rim light',
    negativePrompt: 'blurry, watermark',
    resolution: { width: 1024, height: 576 },
    seed: 42,
    candidates: 4,
    steps: 24,
    cfg: 6.5,
    denoise: 1.0,
    styleRef: 'refs/style.png',
    styleWeight: 0.75,
    controlGuide: { path: 'refs/depth.png', type: 'depth', strength: 0.8 },
    modelProfile: 'sdxl-ipadapter',
    checkpoint: 'sdxl/base.safetensors',
  };
  assert.deepEqual(validateArtGenSpec(validStyle), { ok: true, errors: [] });

  const validInpaintRegions = {
    schemaVersion: 1,
    assetId: 'study_variant',
    mode: 'inpaint-variant',
    prompt: 'replace cabinet with glowing reliquary',
    resolution: { width: 512, height: 512 },
    baseImage: 'refs/base.png',
    regionsNorm: [[0.25, 0.25, 0.5, 0.5]],
    featherPx: 12,
    denoise: 0.75,
  };
  assert.deepEqual(validateArtGenSpec(validInpaintRegions), { ok: true, errors: [] });

  const validInpaintMask = {
    schemaVersion: 1,
    assetId: 'study_variant_mask',
    mode: 'inpaint-variant',
    prompt: 'replace mirror',
    resolution: { width: 512, height: 512 },
    baseImage: 'refs/base.png',
    maskImage: 'refs/mask.png',
  };
  assert.deepEqual(validateArtGenSpec(validInpaintMask), { ok: true, errors: [] });

  const validPortrait = {
    schemaVersion: 1,
    assetId: 'warden_portrait',
    mode: 'portrait-cutout',
    prompt: 'stylized ink portrait bust',
    resolution: { width: 512, height: 512 },
    characterRef: 'refs/char.png',
    cutoutBackend: 'rmbg',
  };
  assert.deepEqual(validateArtGenSpec(validPortrait), { ok: true, errors: [] });

  // XOR violations: both maskImage AND regionsNorm
  const xorBoth = validateArtGenSpec({ ...validInpaintRegions, maskImage: 'refs/mask.png' });
  assert.equal(xorBoth.ok, false);
  assert.ok(xorBoth.errors.some((e) => e.path === '/maskImage'));

  // XOR violations: neither maskImage nor regionsNorm
  const xorNeither = validateArtGenSpec({
    schemaVersion: 1,
    assetId: 'bad_inpaint',
    mode: 'inpaint-variant',
    prompt: 'test',
    resolution: { width: 512, height: 512 },
    baseImage: 'refs/base.png',
  });
  assert.equal(xorNeither.ok, false);
  assert.ok(xorNeither.errors.some((e) => e.path === '/maskImage'));

  // Bounds, multiple-of-8, traversal, unknown keys
  const bad = validateArtGenSpec({
    schemaVersion: 1,
    assetId: '../escape',
    mode: 'style-txt2img',
    prompt: 'test',
    resolution: { width: 500, height: 100 },
    candidates: 5,
    regionsNorm: [[0.8, 0.2, 0.5, 0.2]],
    styleRef: '../secret.png',
    checkpoint: '/abs/model.safetensors',
    extraUnknown: 123,
  });
  assert.equal(bad.ok, false);
  const badPaths = new Set(bad.errors.map((e) => e.path));
  assert.ok(badPaths.has('/assetId'));
  assert.ok(badPaths.has('/resolution/width'));
  assert.ok(badPaths.has('/resolution/height'));
  assert.ok(badPaths.has('/candidates'));
  assert.ok(badPaths.has('/regionsNorm/0'));
  assert.ok(badPaths.has('/styleRef'));
  assert.ok(badPaths.has('/checkpoint'));
  assert.ok(badPaths.has('/extraUnknown'));

  // Prototype pollution
  const polluted = JSON.parse('{"schemaVersion":1,"__proto__":{"x":1}}');
  const polRes = validateArtGenSpec(polluted);
  assert.equal(polRes.ok, false);
  assert.ok(polRes.errors.some((e) => e.path.includes('__proto__')));

  // Report validation
  const validReport = {
    $schema: ART_GEN_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    assetId: 'courtyard_bg',
    mode: 'style-txt2img',
    backend: 'mock',
    modelProfile: 'sdxl-ipadapter',
    resolution: { width: 256, height: 256 },
    seed: 42,
    candidateCount: 1,
    selectedCandidateIndex: 0,
    candidates: [{
      index: 0,
      seed: 42,
      file: 'candidate_0.png',
      width: 256,
      height: 256,
      sha256: 'a'.repeat(64),
      elapsedMs: 12,
      promptId: 'mock-42-0',
    }],
    contactSheetFile: 'contact-sheet.png',
    verdict: 'PASS',
    errors: [],
  };
  assert.deepEqual(validateArtGenReport(validReport), { ok: true, errors: [] });

  const badReport = validateArtGenReport({
    ...validReport,
    selectedCandidateIndex: 2,
    candidates: [{ ...validReport.candidates[0], file: '/etc/passwd', sha256: 'not-hex' }],
  });
  assert.equal(badReport.ok, false);
  assert.ok(badReport.errors.some((e) => e.path === '/selectedCandidateIndex'));
  assert.ok(badReport.errors.some((e) => e.path === '/candidates/0/file'));
  assert.ok(badReport.errors.some((e) => e.path === '/candidates/0/sha256'));

  // CLI validate tests
  const dir = makeTmpDir('pilot2d-d1-');
  try {
    const okSpecPath = path.join(dir, 'ok-spec.json');
    const badSpecPath = path.join(dir, 'bad-spec.json');
    const okRepPath = path.join(dir, 'ok-report.json');
    fs.writeFileSync(okSpecPath, JSON.stringify(validStyle));
    fs.writeFileSync(badSpecPath, JSON.stringify({ ...validInpaintRegions, maskImage: 'refs/mask.png' }));
    fs.writeFileSync(okRepPath, JSON.stringify(validReport));

    const r1 = runCli(['validate', 'art-gen-spec', okSpecPath, '--json']);
    assert.equal(r1.status, 0);
    assert.equal(JSON.parse(r1.stdout).ok, true);

    const r2 = runCli(['validate', 'art-gen-spec', badSpecPath, '--json']);
    assert.equal(r2.status, 1);
    assert.equal(JSON.parse(r2.stdout).ok, false);

    const r3 = runCli(['validate', 'art-gen-report', okRepPath, '--json']);
    assert.equal(r3.status, 0);
    assert.equal(JSON.parse(r3.stdout).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================
// D2: Mask synthesis + bit-exact pixel-lock composite
// ============================================================
test('D2: synthesizeNormalizedMask feathers cleanly and enforceInpaintPixelLock guarantees maxUnmaskedDelta === 0', () => {
  const width = 200;
  const height = 200;
  const maskRgba = synthesizeNormalizedMask({
    width,
    height,
    regionsNorm: [[0.3, 0.3, 0.4, 0.4]],
    featherPx: 12,
  });
  assert.equal(maskRgba.length, width * height * 4);

  // Far exterior -> 0, interior center -> 255, R=G=B and A=255
  const pxAt = (x, y) => {
    const i = (y * width + x) * 4;
    return [maskRgba[i], maskRgba[i + 1], maskRgba[i + 2], maskRgba[i + 3]];
  };
  assert.deepEqual(pxAt(5, 5), [0, 0, 0, 255]);
  assert.deepEqual(pxAt(100, 100), [255, 255, 255, 255]);

  // Verify smooth ramp near boundary (x = 60, y = 100)
  let sawIntermediate = false;
  for (let x = 48; x <= 72; x += 1) {
    const [r, g, b, a] = pxAt(x, 100);
    assert.equal(r, g);
    assert.equal(g, b);
    assert.equal(a, 255);
    if (r > 0 && r < 255) sawIntermediate = true;
  }
  assert.equal(sawIntermediate, true);

  // Pixel cap enforcement (64_000_000)
  assert.throws(
    () => synthesizeNormalizedMask({ width: 10000, height: 10000, regionsNorm: [[0, 0, 1, 1]], featherPx: 0 }),
    (err) => err.exitCode === 2 && err.code === 'PNG_BOMB_LIMIT',
  );

  // Bit-exact pixel lock even when generated image mutates every single pixel
  const baseRgba = new Uint8Array(width * height * 4);
  const generatedRgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < baseRgba.length; i += 1) {
    baseRgba[i] = (i * 31) & 255;
    generatedRgba[i] = baseRgba[i] ^ 0xff;
  }

  const locked = enforceInpaintPixelLock({ baseRgba, generatedRgba, maskRgba, width, height });
  assert.equal(locked.maxUnmaskedDelta, 0);
  assert.equal(locked.passed, true);
  assert.ok(locked.preservedPixelRatio > 0.5 && locked.preservedPixelRatio < 0.9);

  for (let i = 0; i < width * height; i += 1) {
    const pi = i * 4;
    if (maskRgba[pi] === 0) {
      assert.equal(locked.rgba[pi], baseRgba[pi]);
      assert.equal(locked.rgba[pi + 1], baseRgba[pi + 1]);
      assert.equal(locked.rgba[pi + 2], baseRgba[pi + 2]);
      assert.equal(locked.rgba[pi + 3], baseRgba[pi + 3]);
    } else if (maskRgba[pi] === 255) {
      assert.equal(locked.rgba[pi], generatedRgba[pi]);
    }
  }
});

// ============================================================
// D3: Workflow builder + loopback HTTP client + stub E2E
// ============================================================
test('D3: buildComfyWorkflowGraph covers all 3 modes with zero string interpolation', () => {
  assert.deepEqual(computeSdxlWorkingResolution(1920, 1080), { width: 1344, height: 768 });

  const hostilePrompt = 'hallway ", "999": {"class_type": "EvilNode"}, "x": "';
  const gStyle = buildComfyWorkflowGraph(
    {
      schemaVersion: 1,
      assetId: 'bg_test',
      mode: 'style-txt2img',
      prompt: hostilePrompt,
      resolution: { width: 1920, height: 1080 },
      controlGuide: { path: 'refs/canny.png', type: 'canny', strength: 0.7 },
      modelProfile: 'sdxl-ipadapter',
    },
    { styleRef: 'style.png', controlGuide: 'canny.png' },
    101,
  );
  const classes = (g) => new Set(Object.values(g).map((n) => n.class_type));
  assert.ok(classes(gStyle).has('IPAdapterAdvanced'));
  assert.ok(classes(gStyle).has('ControlNetApplyAdvanced'));
  assert.ok(!classes(gStyle).has('EvilNode'));
  assert.equal(gStyle['2'].inputs.text, hostilePrompt);

  const gInpaint = buildComfyWorkflowGraph(
    {
      schemaVersion: 1,
      assetId: 'inp_test',
      mode: 'inpaint-variant',
      prompt: 'new relic',
      resolution: { width: 512, height: 512 },
      baseImage: 'base.png',
      regionsNorm: [[0.2, 0.2, 0.4, 0.4]],
    },
    { baseImage: 'base.png', maskImage: 'mask.png' },
    202,
  );
  assert.ok(classes(gInpaint).has('VAEEncode'));
  assert.ok(classes(gInpaint).has('SetLatentNoiseMask'));
  assert.ok(classes(gInpaint).has('ImageToMask'));
  assert.ok(!classes(gInpaint).has('VAEEncodeForInpaint'));

  const gPortrait = buildComfyWorkflowGraph(
    {
      schemaVersion: 1,
      assetId: 'char_test',
      mode: 'portrait-cutout',
      prompt: 'bust',
      resolution: { width: 512, height: 512 },
      cutoutBackend: 'rmbg',
    },
    { characterRef: 'char.png' },
    303,
  );
  assert.ok(classes(gPortrait).has('RMBG'));
  const rmbgNode = Object.values(gPortrait).find((n) => n.class_type === 'RMBG');
  assert.equal(rmbgNode.inputs.mask_blur, 0);
  assert.equal(rmbgNode.inputs.mask_offset, 0);
  assert.equal(rmbgNode.inputs.invert_output, false);
  assert.equal(rmbgNode.inputs.refine_foreground, false);
  assert.equal(rmbgNode.inputs.unload_model, false);
  assert.equal(rmbgNode.inputs.background, 'Alpha');
  assert.equal(rmbgNode.inputs.background_color, '#222222');

  // Workflow override replaces typed values safely without JSON injection
  const overridden = buildComfyWorkflowGraph(
    { schemaVersion: 1, assetId: 'ov', mode: 'style-txt2img', prompt: hostilePrompt, resolution: { width: 512, height: 512 } },
    {},
    777,
    { workflowOverride: { 1: { class_type: 'KSampler', inputs: { seed: '__PILOT2D_SEED__', text: '__PILOT2D_PROMPT__' } } } },
  );
  assert.equal(overridden['1'].inputs.seed, 777);
  assert.equal(overridden['1'].inputs.text, hostilePrompt);
  assert.equal(Object.keys(overridden).length, 1);
});

test('D3: endpoint safety + live loopback stub E2E + node error & timeout failures', async () => {
  assert.equal(assertSafeComfyEndpoint('http://127.0.0.1:8188/'), 'http://127.0.0.1:8188');
  assert.equal(assertSafeComfyEndpoint('http://localhost:8188'), 'http://localhost:8188');
  assert.equal(assertSafeComfyEndpoint('http://[::1]:8188'), 'http://[::1]:8188');
  assert.equal(assertSafeComfyEndpoint('https://comfy.example.invalid'), 'https://comfy.example.invalid');
  assert.throws(
    () => assertSafeComfyEndpoint('http://comfy.example.invalid:8188'),
    (err) => err.exitCode === 2 && err.code === 'UNSAFE_ENDPOINT',
  );

  // CLI rejects non-loopback plaintext http:// with exit 2
  const dir = makeTmpDir('pilot2d-d3-');
  const stubOk = await startComfyStubServer({ mode: 'ok' });
  const stubErr = await startComfyStubServer({ mode: 'node-error' });
  const stubTimeout = await startComfyStubServer({ mode: 'timeout' });
  try {
    fs.mkdirSync(path.join(dir, 'refs'), { recursive: true });
    writeSampleBasePng(path.join(dir, 'refs', 'base.png'), 256, 256);
    const specPath = path.join(dir, 'spec.json');
    fs.writeFileSync(specPath, JSON.stringify({
      schemaVersion: 1,
      assetId: 'stub_inpaint',
      mode: 'inpaint-variant',
      prompt: 'stub candle replacement',
      resolution: { width: 256, height: 256 },
      seed: 11,
      candidates: 2,
      baseImage: 'refs/base.png',
      regionsNorm: [[0.25, 0.25, 0.5, 0.5]],
      featherPx: 8,
    }));

    // Non-loopback plaintext rejection -> exit 2
    const unsafe = runCli([
      'asset', 'gen', '--spec', specPath, '--out', path.join(dir, 'out-unsafe'),
      '--backend', 'comfyui-local', '--endpoint', 'http://comfy.example.invalid:8188', '--json',
    ]);
    assert.equal(unsafe.status, 2);

    // Live loopback stub E2E -> exit 0 with pixel-lock
    const outOk = path.join(dir, 'out-ok');
    const okRes = await runCliAsync([
      'asset', 'gen', '--spec', specPath, '--out', outOk,
      '--backend', 'comfyui-local', '--endpoint', stubOk.endpoint, '--timeout-ms', '5000', '--json',
    ]);
    assert.equal(okRes.status, 0, okRes.stderr || okRes.stdout);
    const okJson = JSON.parse(okRes.stdout);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.report.pixelLockCheck.maxUnmaskedDelta, 0);
    assert.equal(okJson.report.pixelLockCheck.passed, true);
    assert.equal(stubOk.uploads.length, 2); // base.png + mask.png
    assert.equal(stubOk.prompts.length, 2);
    assert.ok(fs.existsSync(path.join(outOk, 'contact-sheet.png')));
    assert.ok(fs.existsSync(path.join(outOk, 'art-gen-report.json')));

    // ComfyUI execution node error -> exit 1
    const errRes = await runCliAsync([
      'asset', 'gen', '--spec', specPath, '--out', path.join(dir, 'out-err'),
      '--backend', 'comfyui-local', '--endpoint', stubErr.endpoint, '--timeout-ms', '3000', '--json',
    ]);
    assert.equal(errRes.status, 1);
    assert.match(errRes.stdout, /COMFY_EXECUTION_ERROR/);

    // ComfyUI poll timeout -> exit 1
    const toRes = await runCliAsync([
      'asset', 'gen', '--spec', specPath, '--out', path.join(dir, 'out-timeout'),
      '--backend', 'comfyui-local', '--endpoint', stubTimeout.endpoint, '--timeout-ms', '350', '--json',
    ]);
    assert.equal(toRes.status, 1);
    assert.match(toRes.stdout, /COMFY_TIMEOUT/);

    // Direct client API checks
    const client = createComfyClient({ endpoint: stubOk.endpoint });
    const stats = await client.getSystemStats();
    assert.equal(stats.system.os, 'stub');
    const info = await client.getObjectInfo('CheckpointLoaderSimple');
    assert.ok(info.CheckpointLoaderSimple);
  } finally {
    await stubOk.close();
    await stubErr.close();
    await stubTimeout.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================
// D4: Remote dry-run, GPU busy guard, hostile injection, tunnel teardown
// ============================================================
test('D4: remote comfy dry-run, REMOTE_GPU_BUSY guard, hostile input rejection, and clean SSH tunnel teardown', async () => {
  // Validators reject hostile strings
  assert.equal(validateSshHost('gpu-box.local'), 'gpu-box.local');
  assert.throws(() => validateSshHost('host;rm -rf /'), (e) => e.exitCode === 2);
  assert.throws(() => validateBusyProcPattern('proc$(id)'), (e) => e.exitCode === 2);
  assert.throws(() => validateWindowsPath('C:\\Comfy; calc'), (e) => e.exitCode === 2);
  assert.throws(() => validateWindowsPath('C:\\Comfy\\..\\evil'), (e) => e.exitCode === 2);

  // UTF-16LE encoding roundtrip
  const encoded = encodePowerShellUtf16LE('Write-Host 1');
  assert.equal(Buffer.from(encoded, 'base64').toString('utf16le'), 'Write-Host 1');

  // Mock-injected checkRemoteGpuBusy -> REMOTE_GPU_BUSY
  const busyResult = checkRemoteGpuBusy({
    host: 'gpu-host-stub',
    extraBusyProcesses: 'MyRenderer*',
    execFileImpl: (bin, args, opts) => {
      assert.equal(bin, 'ssh');
      assert.equal(opts.shell, false);
      assert.ok(SSH_KEEPALIVE_ARGS.every((a) => args.includes(a)));
      assert.ok(args.includes('-EncodedCommand'));
      return '["UnrealEditor-Win64-Shipping"]';
    },
  });
  assert.equal(busyResult.busy, true);
  assert.deepEqual(busyResult.activeProcesses, ['UnrealEditor-Win64-Shipping']);

  assert.throws(
    () => remoteComfyUp({
      host: 'gpu-host-stub',
      comfyDir: 'C:\\ComfyUI',
      checkGpuBusyImpl: () => ({ busy: true, activeProcesses: ['UnrealBuildTool'], checkedPatterns: ['UnrealBuildTool'] }),
    }),
    (e) => e.exitCode === 1 && e.code === 'REMOTE_GPU_BUSY',
  );

  // Tunnel teardown test with fake child process
  let spawnedOpts = null;
  let killedSignals = [];
  const tunnel = await openSshTunnel({
    host: 'gpu-host-stub',
    remotePort: 8188,
    localPort: 18188,
    waitForPortImpl: async () => {},
    spawnImpl: (bin, args, opts) => {
      assert.equal(bin, 'ssh');
      spawnedOpts = { args, opts };
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = (sig) => {
        killedSignals.push(sig);
        setImmediate(() => child.emit('exit', null, sig));
      };
      return child;
    },
  });
  assert.equal(spawnedOpts.opts.shell, false);
  assert.ok(SSH_KEEPALIVE_ARGS.every((a) => spawnedOpts.args.includes(a)));
  assert.equal(tunnel.endpoint, 'http://127.0.0.1:18188');
  await tunnel.close();
  assert.deepEqual(killedSignals, ['SIGTERM']);

  // Remote runArtGen orchestration tears down tunnel even on success
  const stub = await startComfyStubServer({ mode: 'ok' });
  const dir = makeTmpDir('pilot2d-d4-');
  let tunnelClosed = false;
  try {
    const outRemote = path.join(dir, 'out-remote');
    const res = await runArtGen({
      spec: {
        schemaVersion: 1,
        assetId: 'remote_test',
        mode: 'style-txt2img',
        prompt: 'remote smoke',
        resolution: { width: 256, height: 256 },
        seed: 5,
      },
      outDir: outRemote,
      backend: 'comfyui-remote',
      host: 'gpu-host-stub',
      checkGpuBusyImpl: () => ({ busy: false, activeProcesses: [], checkedPatterns: [] }),
      openTunnelImpl: async () => ({
        endpoint: stub.endpoint,
        close: async () => { tunnelClosed = true; },
      }),
    });
    assert.equal(res.ok, true);
    assert.equal(tunnelClosed, true);

    // CLI dry-run tests (zero real SSH)
    const specPath = path.join(dir, 'spec.json');
    fs.writeFileSync(specPath, JSON.stringify({
      schemaVersion: 1,
      assetId: 'remote_dry',
      mode: 'style-txt2img',
      prompt: 'dry run test',
      resolution: { width: 512, height: 512 },
      seed: 42,
      candidates: 2,
    }));
    const dr = runCli([
      'asset', 'gen', '--spec', specPath, '--backend', 'comfyui-remote',
      '--host', 'gpu-host-stub', '--comfy-dir', 'C:\\ComfyUI', '--dry-run', '--json',
    ]);
    assert.equal(dr.status, 0, dr.stderr);
    const drJson = JSON.parse(dr.stdout);
    assert.equal(drJson.dryRun, true);
    assert.equal(drJson.plannedGraphs.length, 2);
    assert.ok(drJson.remote.gpuCheck.sshArgs.includes('-EncodedCommand'));
    assert.ok(drJson.remote.sshKeepaliveArgs.includes('BatchMode=yes'));

    for (const action of ['status', 'up', 'down']) {
      const cRes = runCli(['comfy', action, '--host', 'gpu-host-stub', '--comfy-dir', 'C:\\ComfyUI', '--dry-run', '--json']);
      assert.equal(cRes.status, 0, cRes.stderr);
      const cJson = JSON.parse(cRes.stdout);
      assert.equal(cJson.dryRun, true);
      assert.equal(cJson.action, action);
      assert.ok(cJson.sshArgs.includes('-EncodedCommand'));
    }

    // Hostile CLI injections rejected with exit 2
    assert.equal(runCli(['comfy', 'status', '--host', 'bad;host', '--dry-run']).status, 2);
    assert.equal(runCli(['comfy', 'up', '--host', 'gpu-host-stub', '--busy-procs', 'bad$(id)', '--dry-run']).status, 2);
    assert.equal(runCli(['comfy', 'up', '--host', 'gpu-host-stub', '--comfy-dir', 'C:\\a;b', '--dry-run']).status, 2);
  } finally {
    await stub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================
// D5: Mock E2E across all 3 modes (--candidates 4 --seed 42 + --prep)
// ============================================================
test('D5: mock backend E2E generates 4 distinct candidates, contact sheet, mask, prepped outputs, and clean reports', () => {
  const dir = makeTmpDir('pilot2d-d5-');
  try {
    fs.mkdirSync(path.join(dir, 'refs'), { recursive: true });
    writeSampleStylePng(path.join(dir, 'refs', 'style.png'));
    const baseImg = writeSampleBasePng(path.join(dir, 'refs', 'base.png'), 256, 256);

    // Mode 1: style-txt2img
    const s1 = path.join(dir, 'spec-style.json');
    const o1 = path.join(dir, 'out-style');
    fs.writeFileSync(s1, JSON.stringify({
      schemaVersion: 1,
      assetId: 'demo_courtyard',
      mode: 'style-txt2img',
      prompt: 'engraved courtyard',
      resolution: { width: 256, height: 256 },
      styleRef: 'refs/style.png',
    }));
    const r1 = runCli(['asset', 'gen', '--spec', s1, '--out', o1, '--backend', 'mock', '--candidates', '4', '--seed', '42', '--json']);
    assert.equal(r1.status, 0, r1.stderr);
    const rep1Raw = fs.readFileSync(path.join(o1, 'art-gen-report.json'), 'utf8');
    assert.equal(rep1Raw.includes(dir), false);
    const rep1 = JSON.parse(rep1Raw);
    assert.equal(new Set(rep1.candidates.map((c) => c.sha256)).size, 4);
    assert.equal(runCli(['validate', 'art-gen-report', path.join(o1, 'art-gen-report.json')]).status, 0);
    assert.ok(fs.existsSync(path.join(o1, 'contact-sheet.png')));

    // Mode 2: inpaint-variant with regionsNorm + featherPx
    const s2 = path.join(dir, 'spec-inpaint.json');
    const o2 = path.join(dir, 'out-inpaint');
    fs.writeFileSync(s2, JSON.stringify({
      schemaVersion: 1,
      assetId: 'demo_relic_swap',
      mode: 'inpaint-variant',
      prompt: 'swap center relic',
      resolution: { width: 256, height: 256 },
      baseImage: 'refs/base.png',
      regionsNorm: [[0.28, 0.28, 0.44, 0.44]],
      featherPx: 12,
    }));
    const r2 = runCli(['asset', 'gen', '--spec', s2, '--out', o2, '--backend', 'mock', '--candidates', '4', '--seed', '42', '--json']);
    assert.equal(r2.status, 0, r2.stderr);
    const rep2Raw = fs.readFileSync(path.join(o2, 'art-gen-report.json'), 'utf8');
    assert.equal(rep2Raw.includes(dir), false);
    const rep2 = JSON.parse(rep2Raw);
    assert.equal(rep2.pixelLockCheck.maxUnmaskedDelta, 0);
    assert.equal(rep2.pixelLockCheck.passed, true);
    assert.equal(new Set(rep2.candidates.map((c) => c.sha256)).size, 4);
    assert.ok(fs.existsSync(path.join(o2, 'mask.png')));
    assert.equal(runCli(['validate', 'art-gen-report', path.join(o2, 'art-gen-report.json')]).status, 0);

    // Independently verify bit-exact preservation on disk for candidate_0.png
    const diskMask = decodePng(fs.readFileSync(path.join(o2, 'mask.png')));
    const diskCand0 = decodePng(fs.readFileSync(path.join(o2, 'candidate_0.png')));
    let maxDelta = 0;
    for (let i = 0; i < 256 * 256; i += 1) {
      const pi = i * 4;
      if (diskMask.data[pi] === 0) {
        for (let c = 0; c < 4; c += 1) {
          maxDelta = Math.max(maxDelta, Math.abs(diskCand0.data[pi + c] - baseImg.data[pi + c]));
        }
      }
    }
    assert.equal(maxDelta, 0);

    // Mode 3: portrait-cutout chained with --prep --art-bible --matte none --godot-tres
    const s3 = path.join(dir, 'spec-portrait.json');
    const o3 = path.join(dir, 'out-portrait');
    fs.writeFileSync(s3, JSON.stringify({
      schemaVersion: 1,
      assetId: 'demo_portrait',
      mode: 'portrait-cutout',
      prompt: 'engraved bust portrait',
      resolution: { width: 256, height: 256 },
      cutoutBackend: 'rmbg',
    }));
    const r3 = runCli([
      'asset', 'gen', '--spec', s3, '--out', o3, '--backend', 'mock',
      '--candidates', '4', '--seed', '42',
      '--prep', '--art-bible', DEMO_ART_BIBLE, '--matte', 'none', '--godot-tres', '--json',
    ]);
    assert.equal(r3.status, 0, r3.stderr);
    const rep3Raw = fs.readFileSync(path.join(o3, 'art-gen-report.json'), 'utf8');
    assert.equal(rep3Raw.includes(dir), false);
    const rep3 = JSON.parse(rep3Raw);
    assert.equal(new Set(rep3.candidates.map((c) => c.sha256)).size, 4);
    assert.equal(rep3.prepResult.outputs.diffuse, 'prepped/demo_portrait.png');
    assert.equal(rep3.prepResult.outputs.normal, 'prepped/demo_portrait_n.png');
    assert.equal(rep3.prepResult.outputs.tres, 'prepped/demo_portrait.tres');
    assert.ok(fs.existsSync(path.join(o3, 'prepped', 'demo_portrait.png')));
    assert.ok(fs.existsSync(path.join(o3, 'prepped', 'demo_portrait_n.png')));
    const tresText = fs.readFileSync(path.join(o3, 'prepped', 'demo_portrait.tres'), 'utf8');
    assert.match(tresText, /res:\/\/assets\/sprites\/demo_portrait\.png/);
    assert.equal(runCli(['validate', 'art-gen-report', path.join(o3, 'art-gen-report.json')]).status, 0);

    // Symlink leaf overwrite protection in outDir
    const oSym = path.join(dir, 'out-sym');
    const outside = path.join(dir, 'outside.txt');
    fs.mkdirSync(oSym, { recursive: true });
    fs.writeFileSync(outside, 'keep');
    fs.symlinkSync(outside, path.join(oSym, 'art-gen-report.json'));
    const symRes = runCli(['asset', 'gen', '--spec', s1, '--out', oSym, '--backend', 'mock', '--json']);
    assert.equal(symRes.status, 2);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'keep');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================
// E1: P1-A Checker P2 hardening regressions (6 fixes)
// ============================================================
test('E1: spec.postPrep.resRoot takes precedence when CLI --res-root is omitted, and CLI overrides it', () => {
  const dir = makeTmpDir('pilot2d-p2-resroot-');
  try {
    const specPath = path.join(dir, 'spec.json');
    const outSpecRoot = path.join(dir, 'out-spec');
    const outCliRoot = path.join(dir, 'out-cli');
    fs.copyFileSync(DEMO_ART_BIBLE, path.join(dir, 'art-bible.json'));
    fs.writeFileSync(specPath, JSON.stringify({
      schemaVersion: 1,
      assetId: 'resroot_test',
      mode: 'portrait-cutout',
      prompt: 'test portrait',
      resolution: { width: 256, height: 256 },
      postPrep: {
        enabled: true,
        matte: 'none',
        godotTres: true,
        resRoot: 'res://custom/characters',
        artBible: 'art-bible.json',
      },
    }));

    const rSpec = runCli(['asset', 'gen', '--spec', specPath, '--out', outSpecRoot, '--backend', 'mock', '--json']);
    assert.equal(rSpec.status, 0, rSpec.stderr || rSpec.stdout);
    const tresText = fs.readFileSync(path.join(outSpecRoot, 'prepped', 'resroot_test.tres'), 'utf8');
    assert.match(tresText, /res:\/\/custom\/characters\/resroot_test\.png/);

    const rCli = runCli([
      'asset', 'gen', '--spec', specPath, '--out', outCliRoot, '--backend', 'mock',
      '--res-root', 'res://override/sprites', '--json',
    ]);
    assert.equal(rCli.status, 0, rCli.stderr || rCli.stdout);
    const cliTres = fs.readFileSync(path.join(outCliRoot, 'prepped', 'resroot_test.tres'), 'utf8');
    assert.match(cliTres, /res:\/\/override\/sprites\/resroot_test\.png/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E1: comfyui-client passes redirect: "error" to fetch', async () => {
  const seen = [];
  const client = createComfyClient({
    endpoint: 'http://127.0.0.1:8188',
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ system: { os: 'stub' }, devices: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  await client.getSystemStats();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].init.redirect, 'error');
});

test('E1: openSshTunnel aborts waitForLocalTcpPort immediately on SSH early exit', async () => {
  let aborted = false;
  let waitSignal = null;
  await assert.rejects(
    () => openSshTunnel({
      host: 'gpu-host-stub',
      remotePort: 8188,
      localPort: 18189,
      timeoutMs: 10_000,
      waitForPortImpl: (_port, _timeout, signal) => {
        waitSignal = signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          }, { once: true });
        });
      },
      spawnImpl: () => {
        const child = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        setTimeout(() => child.emit('exit', 255, null), 10);
        return child;
      },
    }),
    (err) => err.exitCode === 1 && err.code === 'TUNNEL_FAILED',
  );
  assert.ok(waitSignal);
  assert.equal(aborted, true);
});

test('E1: remoteComfyUp quotes paths with spaces and auto-detects portable/venv/root Python layouts', () => {
  const spacedDir = 'D:\\Dev Tools\\ComfyUI Portable';
  const plan = remoteComfyUp({
    host: 'gpu-host-stub',
    port: 8188,
    comfyDir: spacedDir,
    dryRun: true,
  });
  const decodedPs = Buffer.from(plan.encodedCommand, 'base64').toString('utf16le');
  assert.ok(decodedPs.includes(`$dir = '${spacedDir}'`));
  assert.ok(decodedPs.includes("'\"{0}\" -s \"{1}\""));
  assert.ok(decodedPs.includes('python_embeded\\python.exe'));
  assert.ok(decodedPs.includes('venv\\Scripts\\python.exe'));
  assert.ok(decodedPs.includes('CurrentDirectory = $dir'));
});

test('E1: substituteJsonValues performs single-pass replacement without token re-expansion', () => {
  const trickyPrompt = 'sign reading __PILOT2D_WIDTH__ and __PILOT2D_NEGATIVE__';
  const neg = 'blurry, __PILOT2D_SEED__';
  const overridden = buildComfyWorkflowGraph(
    {
      schemaVersion: 1,
      assetId: 'single_pass',
      mode: 'style-txt2img',
      prompt: trickyPrompt,
      negativePrompt: neg,
      resolution: { width: 1024, height: 768 },
    },
    {},
    99,
    {
      workflowOverride: {
        1: {
          class_type: 'TextNode',
          inputs: {
            combined: 'P=__PILOT2D_PROMPT__ | N=__PILOT2D_NEGATIVE__ | W=__PILOT2D_WIDTH__',
            exact: '__PILOT2D_PROMPT__',
          },
        },
      },
    },
  );
  assert.equal(
    overridden['1'].inputs.combined,
    `P=${trickyPrompt} | N=${neg} | W=1024`,
  );
  assert.equal(overridden['1'].inputs.exact, trickyPrompt);
});

test('E1: validateArtGenReport rejects PASS verdict when pixelLockCheck.passed is false', () => {
  const bad = validateArtGenReport({
    $schema: ART_GEN_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    assetId: 'lock_mismatch',
    mode: 'inpaint-variant',
    backend: 'mock',
    modelProfile: 'sdxl-ipadapter',
    resolution: { width: 256, height: 256 },
    seed: 1,
    candidateCount: 1,
    selectedCandidateIndex: 0,
    candidates: [{
      index: 0,
      seed: 1,
      file: 'candidate_0.png',
      width: 256,
      height: 256,
      sha256: 'b'.repeat(64),
      elapsedMs: 10,
      promptId: 'mock-1-0',
    }],
    maskFile: 'mask.png',
    contactSheetFile: 'contact-sheet.png',
    pixelLockCheck: {
      preservedPixelRatio: 0.5,
      maxUnmaskedDelta: 12,
      passed: false,
    },
    verdict: 'PASS',
    errors: [],
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.path === '/verdict'));
});

// ============================================================
// F1 & F2: P1.1 inpaintStrategy (SetLatentNoiseMask default)
// ============================================================
test('F1: validateArtGenSpec accepts valid inpaintStrategy values and rejects invalid ones at /inpaintStrategy', () => {
  const baseSpec = {
    schemaVersion: 1,
    assetId: 'inpaint_strat_test',
    mode: 'inpaint-variant',
    prompt: 'replace painting with mirror',
    resolution: { width: 512, height: 512 },
    baseImage: 'refs/base.png',
    regionsNorm: [[0.25, 0.25, 0.5, 0.5]],
  };

  assert.deepEqual(validateArtGenSpec(baseSpec), { ok: true, errors: [] });
  assert.deepEqual(validateArtGenSpec({ ...baseSpec, inpaintStrategy: 'latent-noise-mask' }), { ok: true, errors: [] });
  assert.deepEqual(validateArtGenSpec({ ...baseSpec, inpaintStrategy: 'vae-encode-inpaint' }), { ok: true, errors: [] });

  for (const invalid of ['unknown', '', 42, null]) {
    const res = validateArtGenSpec({ ...baseSpec, inpaintStrategy: invalid });
    assert.equal(res.ok, false, `Expected rejection for ${JSON.stringify(invalid)}`);
    assert.ok(res.errors.some((e) => e.path === '/inpaintStrategy'), `Expected /inpaintStrategy error for ${JSON.stringify(invalid)}`);
  }

  const dir = makeTmpDir('pilot2d-p11-f1-');
  try {
    const okPath = path.join(dir, 'ok.json');
    const badPath = path.join(dir, 'bad.json');
    fs.writeFileSync(okPath, JSON.stringify({ ...baseSpec, inpaintStrategy: 'latent-noise-mask' }));
    fs.writeFileSync(badPath, JSON.stringify({ ...baseSpec, inpaintStrategy: 'flat-gray' }));

    const rOk = runCli(['validate', 'art-gen-spec', okPath, '--json']);
    assert.equal(rOk.status, 0, rOk.stderr || rOk.stdout);
    assert.equal(JSON.parse(rOk.stdout).ok, true);

    const rBad = runCli(['validate', 'art-gen-spec', badPath, '--json']);
    assert.equal(rBad.status, 1);
    const badJson = JSON.parse(rBad.stdout);
    assert.equal(badJson.ok, false);
    assert.ok(badJson.errors.some((e) => e.path === '/inpaintStrategy'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('F2: buildComfyWorkflowGraph defaults to VAEEncode + SetLatentNoiseMask and switches cleanly to VAEEncodeForInpaint', () => {
  const baseSpec = {
    schemaVersion: 1,
    assetId: 'inp_strat',
    mode: 'inpaint-variant',
    prompt: 'golden lantern replacement',
    resolution: { width: 512, height: 512 },
    baseImage: 'refs/base.png',
    regionsNorm: [[0.2, 0.2, 0.4, 0.4]],
    styleRef: 'refs/style.png',
    modelProfile: 'sdxl-ipadapter',
  };
  const findByClass = (g, classType) => Object.entries(g).find(([, n]) => n.class_type === classType);
  const allByClass = (g, classType) => Object.entries(g).filter(([, n]) => n.class_type === classType);

  // Default (omitted) and explicit 'latent-noise-mask'
  for (const spec of [baseSpec, { ...baseSpec, inpaintStrategy: 'latent-noise-mask' }]) {
    const g = buildComfyWorkflowGraph(spec, {
      baseImage: 'base.png',
      maskImage: 'mask.png',
      styleRef: 'style.png',
    }, 42);
    assert.equal(allByClass(g, 'VAEEncodeForInpaint').length, 0);
    assert.ok(findByClass(g, 'IPAdapterAdvanced'));

    const [ckptId] = findByClass(g, 'CheckpointLoaderSimple');
    const [baseLoadId] = Object.entries(g).find(([, n]) => n.class_type === 'LoadImage' && n.inputs.image === 'base.png');
    const [baseScaleId] = Object.entries(g).find(([, n]) => n.class_type === 'ImageScale' && n.inputs.image[0] === baseLoadId);
    const [toMaskId] = findByClass(g, 'ImageToMask');
    const [vaeEncodeId, vaeEncodeNode] = findByClass(g, 'VAEEncode');
    const [noiseMaskId, noiseMaskNode] = findByClass(g, 'SetLatentNoiseMask');
    const [, samplerNode] = findByClass(g, 'KSampler');
    const [, decodeNode] = findByClass(g, 'VAEDecode');
    const [outScale] = Object.entries(g).filter(([, n]) => n.class_type === 'ImageScale' && n.inputs.width === 512 && n.inputs.height === 512);

    assert.deepEqual(vaeEncodeNode.inputs, {
      pixels: [baseScaleId, 0],
      vae: [ckptId, 2],
    });
    assert.deepEqual(noiseMaskNode.inputs, {
      samples: [vaeEncodeId, 0],
      mask: [toMaskId, 0],
    });
    assert.deepEqual(samplerNode.inputs.latent_image, [noiseMaskId, 0]);
    assert.equal(samplerNode.inputs.denoise, 0.75);
    assert.ok(decodeNode);
    assert.ok(outScale);
  }

  // Explicit 'vae-encode-inpaint'
  const gLegacy = buildComfyWorkflowGraph(
    { ...baseSpec, inpaintStrategy: 'vae-encode-inpaint' },
    { baseImage: 'base.png', maskImage: 'mask.png', styleRef: 'style.png' },
    42,
  );
  assert.equal(allByClass(gLegacy, 'VAEEncode').length, 0);
  assert.equal(allByClass(gLegacy, 'SetLatentNoiseMask').length, 0);
  const [ckptId] = findByClass(gLegacy, 'CheckpointLoaderSimple');
  const [baseLoadId] = Object.entries(gLegacy).find(([, n]) => n.class_type === 'LoadImage' && n.inputs.image === 'base.png');
  const [baseScaleId] = Object.entries(gLegacy).find(([, n]) => n.class_type === 'ImageScale' && n.inputs.image[0] === baseLoadId);
  const [toMaskId] = findByClass(gLegacy, 'ImageToMask');
  const [encId, encNode] = findByClass(gLegacy, 'VAEEncodeForInpaint');
  const [, samplerNode] = findByClass(gLegacy, 'KSampler');

  assert.deepEqual(encNode.inputs, {
    pixels: [baseScaleId, 0],
    vae: [ckptId, 2],
    mask: [toMaskId, 0],
    grow_mask_by: 6,
  });
  assert.deepEqual(samplerNode.inputs.latent_image, [encId, 0]);

  // Invalid strategy rejected with exitCode 2
  assert.throws(
    () => buildComfyWorkflowGraph(baseSpec, { baseImage: 'base.png', maskImage: 'mask.png' }, 1, { inpaintStrategy: 'invalid' }),
    (err) => err.exitCode === 2 && err.code === 'USAGE_ERROR',
  );
});

test('F2: loopback stub E2E and CLI --inpaint-strategy flag routing & exit 2 validation', async () => {
  const dir = makeTmpDir('pilot2d-p11-f2-');
  const stub = await startComfyStubServer({ mode: 'ok' });
  try {
    fs.mkdirSync(path.join(dir, 'refs'), { recursive: true });
    writeSampleBasePng(path.join(dir, 'refs', 'base.png'), 256, 256);

    const specDefault = path.join(dir, 'spec-default.json');
    fs.writeFileSync(specDefault, JSON.stringify({
      schemaVersion: 1,
      assetId: 'stub_inpaint_default',
      mode: 'inpaint-variant',
      prompt: 'ornate clock',
      resolution: { width: 256, height: 256 },
      seed: 7,
      baseImage: 'refs/base.png',
      regionsNorm: [[0.25, 0.25, 0.5, 0.5]],
    }));

    const specLegacy = path.join(dir, 'spec-legacy.json');
    fs.writeFileSync(specLegacy, JSON.stringify({
      schemaVersion: 1,
      assetId: 'stub_inpaint_legacy',
      mode: 'inpaint-variant',
      prompt: 'ornate clock',
      resolution: { width: 256, height: 256 },
      seed: 7,
      baseImage: 'refs/base.png',
      regionsNorm: [[0.25, 0.25, 0.5, 0.5]],
      inpaintStrategy: 'vae-encode-inpaint',
    }));

    const classesOf = (g) => new Set(Object.values(g).map((n) => n.class_type));

    // 1. Default loopback E2E -> VAEEncode + SetLatentNoiseMask, zero VAEEncodeForInpaint
    const rDefault = await runCliAsync([
      'asset', 'gen', '--spec', specDefault, '--out', path.join(dir, 'out-default'),
      '--backend', 'comfyui-local', '--endpoint', stub.endpoint, '--timeout-ms', '5000', '--json',
    ]);
    assert.equal(rDefault.status, 0, rDefault.stderr || rDefault.stdout);
    const defaultJson = JSON.parse(rDefault.stdout);
    assert.equal(defaultJson.report.pixelLockCheck.maxUnmaskedDelta, 0);
    assert.equal(defaultJson.report.pixelLockCheck.passed, true);
    const g0 = stub.prompts[0].graph;
    assert.ok(classesOf(g0).has('VAEEncode'));
    assert.ok(classesOf(g0).has('SetLatentNoiseMask'));
    assert.ok(!classesOf(g0).has('VAEEncodeForInpaint'));

    // 2. Explicit CLI --inpaint-strategy vae-encode-inpaint -> VAEEncodeForInpaint
    const rLegacy = await runCliAsync([
      'asset', 'gen', '--spec', specDefault, '--out', path.join(dir, 'out-legacy'),
      '--backend', 'comfyui-local', '--endpoint', stub.endpoint,
      '--inpaint-strategy', 'vae-encode-inpaint', '--timeout-ms', '5000', '--json',
    ]);
    assert.equal(rLegacy.status, 0, rLegacy.stderr || rLegacy.stdout);
    const g1 = stub.prompts[1].graph;
    assert.ok(classesOf(g1).has('VAEEncodeForInpaint'));
    assert.ok(!classesOf(g1).has('SetLatentNoiseMask'));

    // 3. CLI --inpaint-strategy latent-noise-mask overrides spec.inpaintStrategy
    const rOverride = await runCliAsync([
      'asset', 'gen', '--spec', specLegacy, '--out', path.join(dir, 'out-override'),
      '--backend', 'comfyui-local', '--endpoint', stub.endpoint,
      '--inpaint-strategy', 'latent-noise-mask', '--timeout-ms', '5000', '--json',
    ]);
    assert.equal(rOverride.status, 0, rOverride.stderr || rOverride.stdout);
    const g2 = stub.prompts[2].graph;
    assert.ok(classesOf(g2).has('VAEEncode'));
    assert.ok(classesOf(g2).has('SetLatentNoiseMask'));
    assert.ok(!classesOf(g2).has('VAEEncodeForInpaint'));

    // 4. --dry-run exposes effective inpaintStrategy and planned graph
    const rDry = runCli([
      'asset', 'gen', '--spec', specDefault, '--backend', 'comfyui-local',
      '--endpoint', stub.endpoint, '--inpaint-strategy', 'latent-noise-mask', '--dry-run', '--json',
    ]);
    assert.equal(rDry.status, 0, rDry.stderr || rDry.stdout);
    const dryJson = JSON.parse(rDry.stdout);
    assert.equal(dryJson.inpaintStrategy, 'latent-noise-mask');
    assert.ok(!classesOf(dryJson.plannedGraphs[0].graph).has('VAEEncodeForInpaint'));

    // 5. Invalid / missing --inpaint-strategy -> exit 2
    const rBad = runCli([
      'asset', 'gen', '--spec', specDefault, '--out', path.join(dir, 'out-bad'),
      '--backend', 'mock', '--inpaint-strategy', 'bogus-mode', '--json',
    ]);
    assert.equal(rBad.status, 2);
    assert.equal(JSON.parse(rBad.stdout).error.code, 'USAGE_ERROR');

    const rMissing = runCli([
      'asset', 'gen', '--spec', specDefault, '--out', path.join(dir, 'out-missing'),
      '--backend', 'mock', '--inpaint-strategy', '--json',
    ]);
    assert.equal(rMissing.status, 2);
    assert.equal(JSON.parse(rMissing.stdout).error.code, 'USAGE_ERROR');
  } finally {
    await stub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
