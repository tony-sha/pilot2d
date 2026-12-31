import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import {
  ALLOWED_WEB_SMOKE_MODES,
  ALLOWED_WEB_THEMES,
  analyzeFrameLuminance,
  buildBrandedWebShellHtml,
  bundleSingleHtml,
  cleanupNewUidFiles,
  containsHostPath,
  DEFAULT_SMOKE_TIMEOUT_MS,
  detectProjectMetadata,
  escapeInlineScript,
  EXPORT_REPORT_SCHEMA_URI,
  exportGodot4Project,
  inspectGodotPck,
  inspectZipEntriesSafe,
  resolveExportTemplatesDir,
  runWebSmoke,
  snapshotUidFiles,
  startStaticWebServer,
  validateExportReport,
  validateExportSlug,
  validateWebSmokeReport,
  WEB_SMOKE_REPORT_SCHEMA_URI,
} from '../src/index.mjs';
import { createImage, encodePng, fillRect } from '../src/imaging/png.mjs';

const BIN = path.resolve('bin/pilot2d.mjs');
const FAKE_MAC_PREFIX = '/' + 'Users';

function runCli(args, env = process.env) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env });
}

function hasLocalGodot() {
  const candidates = (typeof process.env.PILOT2D_GODOT_BIN === 'string' && process.env.PILOT2D_GODOT_BIN.length > 0)
    ? [process.env.PILOT2D_GODOT_BIN]
    : ['/Applications/Godot.app/Contents/MacOS/Godot', '/opt/homebrew/bin/godot', 'godot'];
  for (const c of candidates) {
    if (c.startsWith('/') && !fs.existsSync(c)) continue;
    const r = spawnSync(c, ['--version'], { shell: false, encoding: 'utf8', timeout: 5000 });
    if (!r.error && r.status === 0) return true;
  }
  return false;
}

function makeTempDir(prefix = 'pilot2d-p3b-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildSyntheticPck({ version = 4, flags = 0, entries = [] } = {}) {
  const headerSize = version === 2 ? 96 : 104;
  const header = Buffer.alloc(headerSize, 0);
  header.write('GDPC', 0, 'ascii');
  header.writeUInt32LE(version, 4);
  header.writeUInt32LE(4, 8);
  header.writeUInt32LE(8, 12);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE(flags, 20);
  header.writeBigUInt64LE(BigInt(headerSize), 24);

  const dirParts = [];
  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32LE(entries.length, 0);
  dirParts.push(countBuf);

  for (const e of entries) {
    const rawPath = Buffer.from(e.path, 'utf8');
    const pad = (4 - (rawPath.length % 4)) % 4;
    const pathLen = rawPath.length + pad;
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(pathLen, 0);
    const pathBuf = Buffer.alloc(pathLen, 0);
    rawPath.copy(pathBuf, 0);
    const metaBuf = Buffer.alloc(36, 0);
    metaBuf.writeBigUInt64LE(BigInt(e.offset ?? 0), 0);
    metaBuf.writeBigUInt64LE(BigInt(e.size ?? 0), 8);
    // 16 bytes md5 at 16..31
    metaBuf.writeUInt32LE(e.flags ?? 0, 32);
    dirParts.push(lenBuf, pathBuf, metaBuf);
  }

  const dirBuf = Buffer.concat(dirParts);
  const payload = Buffer.alloc(16, 0xab);
  if (version === 2) {
    return Buffer.concat([header, dirBuf, payload]);
  }
  const dirOffset = headerSize + payload.length;
  header.writeBigUInt64LE(BigInt(dirOffset), 32);
  return Buffer.concat([header, payload, dirBuf]);
}

function makeSampleExportReport(webAudit) {
  return {
    $schema: EXPORT_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    projectSlug: 'demo-web',
    appName: 'Demo Web',
    appId: 'com.pilot2d.demo_web',
    version: '1.0.0',
    mode: 'release',
    godotVersion: '4.8.stable.official.6b1d9928d',
    templatesVersion: '4.8.stable',
    createdAt: '2026-12-28T09:00:00.000Z',
    durationMs: 1200,
    ok: true,
    targets: [
      {
        target: 'web',
        status: 'passed',
        artifactType: 'web-bundle',
        artifactPath: 'web/demo-web-web.zip',
        sha256: 'a'.repeat(64),
        sizeBytes: 12345,
        durationMs: 1000,
        signed: false,
        signMode: 'none',
        files: [],
        verification: { indexHtml: true, wasmMagicOk: true, pckMagicOk: true, zipValid: true, zipEntries: 4 },
        ...(webAudit ? { webAudit } : {}),
        warnings: [],
        errors: [],
        notes: [],
      },
    ],
    warnings: [],
    errors: [],
    notes: [],
  };
}

function makeSampleSmokeReport(overrides = {}) {
  return {
    $schema: WEB_SMOKE_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    createdAt: '2026-12-28T09:00:00.000Z',
    ok: true,
    targetDirName: 'web',
    chromeVersion: 'Google Chrome 159.0.0.0',
    bootMs: 1200,
    settleMs: 500,
    canvasFound: true,
    canvasSize: [1280, 720],
    webglDrawCalls: 12,
    loadingOverlayHidden: true,
    coopCoep: false,
    screenshotFile: 'smoke-screenshot.png',
    nonBlank: true,
    luminanceStdDev: 24.5,
    luminanceMean: 60.2,
    uniqueColorSample: 120,
    consoleErrors: [],
    pageErrors: [],
    webglErrors: [],
    httpErrors: [],
    warnings: [],
    ...overrides,
  };
}

function httpGetRaw(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: rawPath, method: 'GET' },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('B1: --slug validation, non-ASCII config/name fallback chain, and .uid snapshot cleanup', () => {
  assert.equal(validateExportSlug('demo-web_1.0'), 'demo-web_1.0');
  for (const bad of ['', 'UPPER', '-lead', '../escape', 'a b', '中文', 'a'.repeat(65)]) {
    assert.throws(() => validateExportSlug(bad), (err) => err.exitCode === 2);
  }

  const root = makeTempDir('pilot2d-b1-');
  try {
    const asciiDir = path.join(root, 'my-game-dir');
    fs.mkdirSync(asciiDir, { recursive: true });
    fs.writeFileSync(
      path.join(asciiDir, 'project.godot'),
      'config_version=5\n\n[application]\n\nconfig/name="纯中文标题"\n',
      'utf8',
    );
    assert.equal(detectProjectMetadata(asciiDir).slug, 'my-game-dir');
    assert.equal(detectProjectMetadata(asciiDir, { slugOverride: 'custom-slug' }).slug, 'custom-slug');

    const nonAsciiDir = path.join(root, '纯中文目录');
    fs.mkdirSync(nonAsciiDir, { recursive: true });
    fs.writeFileSync(
      path.join(nonAsciiDir, 'project.godot'),
      'config_version=5\n\n[application]\n\nconfig/name="纯中文标题"\n',
      'utf8',
    );
    assert.equal(detectProjectMetadata(nonAsciiDir).slug, 'pilot2d-app');

    // .uid snapshot + cleanup leaves pre-existing .uid untouched and removes only newly created files
    const scriptsDir = path.join(asciiDir, 'scripts');
    fs.mkdirSync(scriptsDir, { recursive: true });
    const existingUid = path.join(scriptsDir, 'existing.gd.uid');
    const newUid = path.join(scriptsDir, 'generated.gd.uid');
    const godotIgnoredUid = path.join(asciiDir, '.godot', 'internal.uid');
    fs.mkdirSync(path.dirname(godotIgnoredUid), { recursive: true });
    fs.writeFileSync(existingUid, 'uid://existing\n', 'utf8');
    fs.writeFileSync(godotIgnoredUid, 'uid://godot\n', 'utf8');

    const snap = snapshotUidFiles(asciiDir);
    assert.equal(snap.has('scripts/existing.gd.uid'), true);
    assert.equal(snap.has('.godot/internal.uid'), false);

    fs.writeFileSync(newUid, 'uid://generated\n', 'utf8');
    const removed = cleanupNewUidFiles(asciiDir, snap);
    assert.deepEqual(removed, ['scripts/generated.gd.uid']);
    assert.equal(fs.existsSync(existingUid), true);
    assert.equal(fs.existsSync(newUid), false);
    assert.equal(fs.existsSync(godotIgnoredUid), true);

    // Symlink escape inside project rejected by snapshotUidFiles
    const outsideFile = path.join(root, 'outside.txt');
    fs.writeFileSync(outsideFile, 'secret', 'utf8');
    fs.symlinkSync(outsideFile, path.join(scriptsDir, 'escape.uid'));
    assert.throws(() => snapshotUidFiles(asciiDir), (err) => err.code === 'SYMLINK_ESCAPE');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('B2: branded web shells are self-contained, zero-CDN, escaped, and reject invalid/conflicting flags', () => {
  for (const theme of ALLOWED_WEB_THEMES) {
    const html = buildBrandedWebShellHtml({ theme, title: 'Demo <Game> & "Co"' });
    assert.match(html, /\$GODOT_URL/);
    assert.match(html, /\$GODOT_CONFIG/);
    assert.match(html, /\$GODOT_HEAD_INCLUDE/);
    assert.match(html, /Demo &lt;Game&gt; &amp; &quot;Co&quot;/);
    assert.doesNotMatch(html, /https?:\/\//i);
    assert.match(html, new RegExp(`data-pilot2d-theme="${theme}"`));
  }

  const defaultTitleHtml = buildBrandedWebShellHtml({ theme: 'noir' });
  assert.match(defaultTitleHtml, /<title>\$GODOT_PROJECT_NAME<\/title>/);
  assert.throws(() => buildBrandedWebShellHtml({ theme: 'neon' }), (err) => err.exitCode === 2);

  const root = makeTempDir('pilot2d-b2-');
  try {
    const proj = path.join(root, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(
      path.join(proj, 'project.godot'),
      'config_version=5\n\n[application]\n\nconfig/name="Shell Test"\n',
      'utf8',
    );
    const customShell = path.join(root, 'custom.html');
    fs.writeFileSync(customShell, '<!doctype html><html><body>$GODOT_CONFIG</body></html>', 'utf8');
    const symlinkShell = path.join(root, 'link.html');
    fs.symlinkSync(customShell, symlinkShell);
    const hugeShell = path.join(root, 'huge.html');
    fs.writeFileSync(hugeShell, Buffer.alloc(1024 * 1024 + 1, 'a'));

    // CLI rejections -> exit 2
    assert.equal(runCli(['export', '--project', proj, '--targets', 'web', '--web-theme', 'bad', '--dry-run']).status, 2);
    assert.equal(runCli(['export', '--project', proj, '--targets', 'web', '--web-theme', 'noir', '--web-shell', customShell, '--dry-run']).status, 2);
    assert.equal(runCli(['export', '--project', proj, '--targets', 'web', '--web-shell', symlinkShell, '--dry-run']).status, 2);
    assert.equal(runCli(['export', '--project', proj, '--targets', 'web', '--web-shell', hugeShell, '--dry-run']).status, 2);
    assert.equal(runCli(['export', '--project', proj, '--targets', 'web', '--slug', 'BAD/SLUG', '--dry-run']).status, 2);

    // Valid dry-run with --web-theme noir & --slug
    const okDry = runCli(['export', '--project', proj, '--targets', 'web', '--web-theme', 'noir', '--slug', 'my-web-demo', '--dry-run', '--json']);
    assert.equal(okDry.status, 0);
    const parsed = JSON.parse(okDry.stdout);
    assert.equal(parsed.projectSlug, 'my-web-demo');
    assert.equal(parsed.webTheme, 'noir');

    // Valid dry-run with --web-shell
    const okCustom = runCli(['export', '--project', proj, '--targets', 'web', '--web-shell', customShell, '--dry-run', '--json']);
    assert.equal(okCustom.status, 0);
    assert.equal(JSON.parse(okCustom.stdout).webTheme, 'custom');

    // Direct API check
    assert.throws(() => exportGodot4Project({ projectDir: proj, targets: 'web', webShell: symlinkShell, dryRun: true }), (err) => err.code === 'SYMLINK_ESCAPE');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('B3: inspectGodotPck parses GDPC v2/v3/v4 safely, rejects malformed buffers, and validates webAudit schema', () => {
  const entries = Array.from({ length: 12 }, (_, idx) => ({
    path: `assets/item_${idx}.bin`,
    size: (idx + 1) * 100,
    flags: idx === 11 ? 2 : 0, // mark item_11 removed
  }));

  for (const version of [2, 3, 4]) {
    const buf = buildSyntheticPck({ version, flags: version >= 3 ? 2 : 0, entries });
    const parsed = inspectGodotPck(buf);
    assert.equal(parsed.formatVersion, version);
    assert.equal(parsed.fileCount, 12);
    assert.equal(parsed.topAssets.length, 10);
    assert.equal(parsed.topAssets[0].path, 'res://assets/item_10.bin');
    assert.equal(parsed.topAssets[0].sizeBytes, 1100);
    assert.equal(parsed.totalEmbeddedBytes, 6600);
  }

  // Crafted / malformed buffers -> Pilot2DError, zero OOB crashes
  assert.throws(() => inspectGodotPck(Buffer.alloc(10)), (err) => err.code === 'PCK_INVALID');
  assert.throws(() => inspectGodotPck(Buffer.from('NOPE' + '\0'.repeat(120))), (err) => err.code === 'PCK_INVALID');
  assert.throws(() => inspectGodotPck(buildSyntheticPck({ version: 4, flags: 1 })), (err) => err.code === 'PCK_ENCRYPTED');

  const badVer = buildSyntheticPck({ version: 4 });
  badVer.writeUInt32LE(99, 4);
  assert.throws(() => inspectGodotPck(badVer), (err) => err.code === 'PCK_UNSUPPORTED_VERSION');

  const hugeCount = buildSyntheticPck({ version: 4 });
  const dirOff = Number(hugeCount.readBigUInt64LE(32));
  hugeCount.writeUInt32LE(250_000, dirOff);
  assert.throws(() => inspectGodotPck(hugeCount), (err) => err.code === 'PCK_INVALID');

  const traversalPck = buildSyntheticPck({ version: 4, entries: [{ path: '../secret.txt', size: 10 }] });
  assert.throws(() => inspectGodotPck(traversalPck), (err) => err.code === 'PCK_INVALID');

  const hugePathLen = Buffer.alloc(128, 0);
  hugePathLen.write('GDPC', 0, 'ascii');
  hugePathLen.writeUInt32LE(4, 4);
  hugePathLen.writeBigUInt64LE(104n, 24);
  hugePathLen.writeBigUInt64LE(104n, 32);
  hugePathLen.writeUInt32LE(1, 104);
  hugePathLen.writeUInt32LE(99999, 108);
  assert.throws(() => inspectGodotPck(hugePathLen), (err) => err.code === 'PCK_INVALID');

  // export-report/v1 webAudit schema checks
  const validReport = makeSampleExportReport({
    rawTransferBytes: 2048,
    gzipEstimateBytes: 1024,
    maxGzipBytes: 30 * 1024 * 1024,
    overBudget: false,
    pckFormatVersion: 4,
    pckFileCount: 1,
    topPckAssets: [{ path: 'res://main.gdc', sizeBytes: 512 }],
    webTheme: 'noir',
  });
  assert.equal(validateExportReport(validReport).ok, true);

  const badUnknown = makeSampleExportReport({
    rawTransferBytes: 10,
    gzipEstimateBytes: 5,
    maxGzipBytes: 100,
    overBudget: false,
    pckFormatVersion: 4,
    pckFileCount: 0,
    topPckAssets: [],
    extraField: true,
  });
  assert.equal(validateExportReport(badUnknown).ok, false);

  const badHostPath = makeSampleExportReport({
    rawTransferBytes: 10,
    gzipEstimateBytes: 5,
    maxGzipBytes: 100,
    overBudget: false,
    pckFormatVersion: 4,
    pckFileCount: 0,
    topPckAssets: [{ path: `res://${FAKE_MAC_PREFIX}/alice/secret.png`, sizeBytes: 5 }],
  });
  assert.equal(validateExportReport(badHostPath).ok, false);
});

test('B4: web-smoke schema, doctor chrome probe, dry-run, static server containment, and luminance gate', async () => {
  // Schema validation & default timeout
  assert.equal(DEFAULT_SMOKE_TIMEOUT_MS, 30_000);
  assert.equal(validateWebSmokeReport(makeSampleSmokeReport()).ok, true);
  assert.equal(validateWebSmokeReport(makeSampleSmokeReport({ unknownKey: 1 })).ok, false);
  assert.equal(validateWebSmokeReport(makeSampleSmokeReport({ webglDrawCalls: -1 })).ok, false);
  assert.equal(validateWebSmokeReport(makeSampleSmokeReport({ webglDrawCalls: 1.5 })).ok, false);
  assert.equal(validateWebSmokeReport(makeSampleSmokeReport({ loadingOverlayHidden: 'yes' })).ok, false);
  assert.equal(validateWebSmokeReport(makeSampleSmokeReport({ consoleErrors: [`${FAKE_MAC_PREFIX}/alice/err`] })).ok, false);
  const polluted = JSON.parse('{"$schema":"pilot2d://schemas/web-smoke-report/v1","__proto__":{"x":1}}');
  assert.equal(validateWebSmokeReport(polluted).ok, false);

  // doctor --json includes chrome without host paths
  const docRes = runCli(['doctor', '--json']);
  assert.equal(docRes.status, 0);
  const docJson = JSON.parse(docRes.stdout);
  assert.equal(typeof docJson.tools.chrome.found, 'boolean');
  assert.equal(containsHostPath(JSON.stringify(docJson.tools.chrome)), false);

  const root = makeTempDir('pilot2d-b4-');
  const webDir = path.join(root, 'web');
  const outDir = path.join(root, 'out');
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><canvas></canvas>', 'utf8');
  fs.writeFileSync(path.join(webDir, 'index.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
  const outsideSecret = path.join(root, 'secret.txt');
  fs.writeFileSync(outsideSecret, 'NOPE', 'utf8');
  fs.symlinkSync(outsideSecret, path.join(webDir, 'leak.txt'));

  try {
    // CLI dry-run works offline
    const dryRes = runCli(['web', 'smoke', '--dir', webDir, '--dry-run', '--json']);
    assert.equal(dryRes.status, 0);
    const dryJson = JSON.parse(dryRes.stdout);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.executed, false);

    // Static server containment & MIME types & COOP/COEP
    const srv = await startStaticWebServer({ rootDir: webDir, coopCoep: true });
    try {
      const okHtml = await httpGetRaw(srv.port, '/');
      assert.equal(okHtml.statusCode, 200);
      assert.match(okHtml.headers['content-type'], /text\/html/);
      assert.equal(okHtml.headers['cross-origin-opener-policy'], 'same-origin');
      assert.equal(okHtml.headers['cross-origin-embedder-policy'], 'require-corp');

      const okWasm = await httpGetRaw(srv.port, '/index.wasm');
      assert.equal(okWasm.statusCode, 200);
      assert.equal(okWasm.headers['content-type'], 'application/wasm');

      for (const badPath of ['/../secret.txt', '/%2e%2e/secret.txt', '/%2E%2E/secret.txt', '/foo\\bar', '/%00', '/leak.txt']) {
        const res = await httpGetRaw(srv.port, badPath);
        assert.equal(res.statusCode, 403, `Expected 403 for ${badPath}, got ${res.statusCode}`);
      }
      const missing = await httpGetRaw(srv.port, '/does-not-exist.js');
      assert.equal(missing.statusCode, 404);
    } finally {
      await srv.close();
    }

    // Luminance gate: blank vs non-blank
    const blankImg = createImage(32, 32, [10, 10, 10, 255]);
    assert.equal(analyzeFrameLuminance(blankImg).nonBlank, false);

    const richImg = createImage(64, 64, [18, 18, 22, 255]);
    fillRect(richImg, 8, 8, 24, 24, [180, 60, 60, 255]);
    fillRect(richImg, 36, 20, 20, 32, [220, 210, 180, 255]);
    assert.equal(analyzeFrameLuminance(richImg).nonBlank, true);

    // Injected runWebSmoke pass & fail (including zero-draw-call & visible-overlay fail-closed gates)
    const passRes = await runWebSmoke({
      webDir,
      outDir,
      chromeProbeFn: () => ({ status: 0, stdout: 'Chrome 159.0', stderr: '' }),
      smokeRunnerImpl: async () => ({
        bootMs: 320,
        canvasFound: true,
        canvasSize: [1280, 720],
        webglDrawCalls: 8,
        loadingOverlayHidden: true,
        pngBuffer: encodePng(richImg),
      }),
    });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.exitCode, 0);
    assert.equal(passRes.webglDrawCalls, 8);
    assert.equal(passRes.loadingOverlayHidden, true);
    const valRes = runCli(['validate', 'web-smoke-report', path.join(outDir, 'web-smoke-report.json'), '--json']);
    assert.equal(valRes.status, 0);
    assert.equal(containsHostPath(fs.readFileSync(path.join(outDir, 'web-smoke-report.json'), 'utf8')), false);

    const zeroDrawFail = await runWebSmoke({
      webDir,
      outDir: path.join(root, 'out-zero-draw'),
      chromeProbeFn: () => ({ status: 0, stdout: 'Chrome 159.0', stderr: '' }),
      smokeRunnerImpl: async () => ({
        bootMs: 500,
        canvasFound: true,
        canvasSize: [1280, 720],
        webglDrawCalls: 0,
        loadingOverlayHidden: true,
        pngBuffer: encodePng(richImg),
      }),
    });
    assert.equal(zeroDrawFail.ok, false);
    assert.equal(zeroDrawFail.exitCode, 1);

    const failRes = await runWebSmoke({
      webDir,
      outDir: path.join(root, 'out-fail'),
      chromeProbeFn: () => ({ status: 0, stdout: 'Chrome 159.0', stderr: '' }),
      smokeRunnerImpl: async () => ({
        bootMs: 120,
        canvasFound: true,
        canvasSize: [1280, 720],
        webglDrawCalls: 0,
        loadingOverlayHidden: false,
        pngBuffer: encodePng(blankImg),
        consoleErrors: [`boom at ${FAKE_MAC_PREFIX}/alice/index.js:1`],
      }),
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 1);
    assert.equal(containsHostPath(JSON.stringify(failRes)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('B5: pilot2d_funnel.gd is zero-PII, verify-safe, lint-clean, and passes Godot 4.8 --preflight-only', () => {
  const funnelPath = path.resolve('templates/godot4-2d/addons/pilot2d_runtime/pilot2d_funnel.gd');
  const source = fs.readFileSync(funnelPath, 'utf8');
  assert.match(source, /@export var endpoint_url: String = ""/);
  assert.match(source, /is_verify_mode/);
  assert.match(source, /begins_with\("https:\/\/"\)/);
  assert.match(source, /sendBeacon/);
  assert.match(source, /localStorage/);
  assert.match(source, /dump_events_json/);
  assert.doesNotMatch(source, /JavaScriptBridge\.eval\s*\(/);
  assert.equal(containsHostPath(source), false);

  const root = makeTempDir('pilot2d-b5-');
  const proj = path.join(root, 'proj');
  try {
    assert.equal(runCli(['init', proj, '--template', 'godot4-2d', '--json']).status, 0);
    assert.equal(fs.existsSync(path.join(proj, 'addons', 'pilot2d_runtime', 'pilot2d_funnel.gd')), true);

    const lintRes = runCli(['lint', 'de-ai', '--project', proj, '--json']);
    assert.equal(lintRes.status, 0, lintRes.stdout + lintRes.stderr);
    assert.equal(JSON.parse(lintRes.stdout).findingsCount, 0);

    if (hasLocalGodot()) {
      const preflightRes = runCli([
        'verify',
        '--project', proj,
        '--script', path.join(proj, 'pilot2d', 'demo-replay.json'),
        '--gate', path.join(proj, 'pilot2d', 'demo-gate.json'),
        '--preflight-only',
        '--json',
      ]);
      assert.equal(preflightRes.status, 0, preflightRes.stdout + preflightRes.stderr);
      const pfJson = JSON.parse(preflightRes.stdout);
      assert.equal(pfJson.ok, true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  'B6: live Godot 4.8 noir Web export + real headless Chrome 159 WebGL2 smoke + negative broken-page check',
  { skip: process.env.PILOT2D_TEST_WEB_SMOKE !== '1' },
  () => {
    const root = makeTempDir('pilot2d-b6-live-');
    const proj = path.join(root, 'demo-proj');
    const exportOut = path.join(root, 'export-out');
    const smokeOut = path.join(root, 'smoke-out');
    const brokenDir = path.join(root, 'broken-web');
    const brokenOut = path.join(root, 'broken-out');
    const archiveDir = process.env.PILOT2D_ARCHIVE_P3B_DIR || '';

    try {
      assert.equal(runCli(['init', proj, '--template', 'godot4-2d', '--resolution', '1280x720', '--json']).status, 0);

      // Add a pre-existing .uid file that MUST survive export cleanup
      const sentinelUid = path.join(proj, 'scripts', 'sentinel_keep.gd.uid');
      fs.writeFileSync(sentinelUid, 'uid://keep_me\n', 'utf8');

      // Real Godot 4.8 headless web export with noir theme + explicit slug
      const expRes = runCli([
        'export',
        '--project', proj,
        '--targets', 'web',
        '--web-theme', 'noir',
        '--slug', 'demo-web',
        '--out', exportOut,
        '--json',
      ]);
      assert.equal(expRes.status, 0, expRes.stdout + expRes.stderr);
      const expJson = JSON.parse(expRes.stdout);
      assert.equal(expJson.ok, true);
      assert.equal(expJson.projectSlug, 'demo-web');

      // Validate export-report.json and zero host paths
      const expReportPath = path.join(exportOut, 'export-report.json');
      const expReportText = fs.readFileSync(expReportPath, 'utf8');
      assert.equal(containsHostPath(expReportText), false);
      assert.equal(runCli(['validate', 'export-report', expReportPath, '--json']).status, 0);

      const webTarget = expJson.targets.find((t) => t.target === 'web');
      assert.ok(webTarget?.webAudit);
      assert.equal(webTarget.webAudit.webTheme, 'noir');
      assert.equal(webTarget.webAudit.pckFormatVersion, 4);
      assert.ok(webTarget.webAudit.pckFileCount > 0);
      assert.ok(webTarget.webAudit.topPckAssets.length > 0);
      assert.ok(webTarget.webAudit.topPckAssets.length <= 10);
      assert.ok(webTarget.webAudit.gzipEstimateBytes > 0);
      assert.equal(webTarget.webAudit.overBudget, false);

      // Branded noir HTML contains zero external CDNs
      const exportedHtml = fs.readFileSync(path.join(exportOut, 'web', 'index.html'), 'utf8');
      assert.match(exportedHtml, /data-pilot2d-theme="noir"/);
      assert.doesNotMatch(exportedHtml, /https?:\/\//i);

      // Strict zero-diff .uid cleanup: sentinel kept, newly generated removed!
      assert.equal(fs.existsSync(sentinelUid), true);
      const leftoverSnap = snapshotUidFiles(proj);
      assert.deepEqual([...leftoverSnap], ['scripts/sentinel_keep.gd.uid']);

      // Live headless Chrome WebGL2 smoke test
      const smokeRes = runCli([
        'web', 'smoke',
        '--dir', path.join(exportOut, 'web'),
        '--out', smokeOut,
        '--timeout-ms', '30000',
        '--settle-ms', '2000',
        '--json',
      ]);
      assert.equal(smokeRes.status, 0, smokeRes.stdout + smokeRes.stderr);
      const smokeJson = JSON.parse(smokeRes.stdout);
      assert.equal(smokeJson.ok, true);
      assert.equal(smokeJson.canvasFound, true);
      assert.ok(smokeJson.webglDrawCalls > 0, `Expected webglDrawCalls > 0, got ${smokeJson.webglDrawCalls}`);
      assert.equal(smokeJson.loadingOverlayHidden, true);
      assert.ok(smokeJson.bootMs > 0);
      assert.equal(smokeJson.nonBlank, true);
      assert.equal(smokeJson.consoleErrors.length, 0);
      assert.equal(smokeJson.pageErrors.length, 0);
      assert.equal(smokeJson.webglErrors.length, 0);
      assert.equal(smokeJson.httpErrors.length, 0);

      const smokeReportPath = path.join(smokeOut, 'web-smoke-report.json');
      const smokeReportText = fs.readFileSync(smokeReportPath, 'utf8');
      assert.equal(containsHostPath(smokeReportText), false);
      assert.equal(runCli(['validate', 'web-smoke-report', smokeReportPath, '--json']).status, 0);

      const shotPath = path.join(smokeOut, 'smoke-screenshot.png');
      assert.ok(fs.existsSync(shotPath) && fs.statSync(shotPath).size > 1024);

      if (archiveDir) {
        fs.mkdirSync(archiveDir, { recursive: true });
        fs.copyFileSync(expReportPath, path.join(archiveDir, 'export-report.json'));
        fs.copyFileSync(smokeReportPath, path.join(archiveDir, 'web-smoke-report.json'));
        fs.copyFileSync(shotPath, path.join(archiveDir, 'smoke-screenshot.png'));
      }

      // Negative smoke test: mock stuck-at-14% loading screen with <canvas> + visible #status + non-blank bar + 0 WebGL draw calls -> exit 1
      const stuckDir = path.join(root, 'stuck-web');
      const stuckOut = path.join(root, 'stuck-out');
      fs.mkdirSync(stuckDir, { recursive: true });
      fs.writeFileSync(
        path.join(stuckDir, 'index.html'),
        [
          '<!doctype html><html><head><meta charset="utf-8"><style>',
          'html,body{margin:0;height:100%;background:#111318;overflow:hidden;font-family:sans-serif;color:#e6e8ec}',
          'canvas{width:1280px;height:720px;display:block}',
          '#status{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;background:radial-gradient(circle at 50% 42%,#252a36 0%,#0f1116 74%);z-index:10}',
          '#status-progress{width:320px;height:10px;border:1px solid #4a5162;background:#1a1d24;margin-top:12px}',
          '#status-progress-fill{width:14%;height:100%;background:#d8a359}',
          '</style></head><body>',
          '<canvas id="canvas" width="1280" height="720"></canvas>',
          '<div id="status" role="status"><div>Loading 14%</div><div id="status-progress"><div id="status-progress-fill"></div></div></div>',
          '</body></html>',
        ].join('\n'),
        'utf8',
      );
      const stuckRes = runCli([
        'web', 'smoke',
        '--dir', stuckDir,
        '--out', stuckOut,
        '--timeout-ms', '4000',
        '--settle-ms', '200',
        '--json',
      ]);
      assert.equal(stuckRes.status, 1, stuckRes.stdout + stuckRes.stderr);
      const stuckJson = JSON.parse(stuckRes.stdout);
      assert.equal(stuckJson.ok, false);
      assert.equal(stuckJson.canvasFound, true);
      assert.equal(stuckJson.webglDrawCalls, 0);
      assert.equal(stuckJson.loadingOverlayHidden, false);
      assert.equal(stuckJson.nonBlank, true);
      assert.equal(runCli(['validate', 'web-smoke-report', path.join(stuckOut, 'web-smoke-report.json'), '--json']).status, 0);

      // Negative smoke test against broken HTML page -> exit 1 with exact errors
      fs.mkdirSync(brokenDir, { recursive: true });
      fs.writeFileSync(
        path.join(brokenDir, 'index.html'),
        '<!doctype html><html><body><script>console.error("deliberate-smoke-err"); throw new Error("deliberate-uncaught-err");</script></body></html>',
        'utf8',
      );
      const negRes = runCli([
        'web', 'smoke',
        '--dir', brokenDir,
        '--out', brokenOut,
        '--timeout-ms', '10000',
        '--settle-ms', '300',
        '--json',
      ]);
      assert.equal(negRes.status, 1, negRes.stdout + negRes.stderr);
      const negJson = JSON.parse(negRes.stdout);
      assert.equal(negJson.ok, false);
      assert.ok(negJson.consoleErrors.some((e) => e.includes('deliberate-smoke-err')));
      assert.ok(negJson.pageErrors.some((e) => e.includes('deliberate-uncaught-err')));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test('D1: bundleSingleHtml safely escapes </script>/<!--, preserves $&/$$, strips sibling links, gzips assets, and inlines worklets', () => {
  assert.equal(escapeInlineScript('a</script>b</SCRIPT>c<!--d$&$$e'), 'a<\\/script>b<\\/SCRIPT>c<\\!--d$&$$e');

  const root = makeTempDir('pilot2d-d1-');
  const webDir = path.join(root, 'web');
  const outsideFile = path.join(root, 'outside.js');
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(outsideFile, 'console.log("outside");', 'utf8');

  const syntheticHtml = [
    '<!doctype html><html><head>',
    '<link rel="icon" href="data:,">',
    '<link id="-gd-engine-icon" rel="icon" type="image/png" href="index.icon.png" />',
    '<link rel="apple-touch-icon" href="./index.apple-touch-icon.png"/>',
    '<link rel="manifest" href="index.manifest.json">',
    '</head><body data-pilot2d-theme="noir">',
    '<canvas id="canvas"></canvas>',
    '<script src="./index.js"></script>',
    '</body></html>',
  ].join('\n');

  const maliciousJs = [
    'window.__d1 = { tag: "</script><script>alert(1)</script>", upper: "</SCRIPT>", comment: "<!--x-->" };',
    'window.__d1Dollar = "$& $$ $\' $`";',
  ].join('\n');

  const wasmRaw = Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d]), Buffer.alloc(1024, 0x42)]);
  const pckRaw = Buffer.concat([Buffer.from('GDPC', 'ascii'), Buffer.alloc(2048, 0x7e)]);
  const workletA = Buffer.from('class A extends AudioWorkletProcessor { process() { return true; } } registerProcessor("a", A);', 'utf8');
  const workletB = Buffer.from('class B extends AudioWorkletProcessor { process() { return true; } } registerProcessor("b", B);', 'utf8');

  try {
    fs.writeFileSync(path.join(webDir, 'index.html'), syntheticHtml, 'utf8');
    fs.writeFileSync(path.join(webDir, 'index.js'), maliciousJs, 'utf8');
    fs.writeFileSync(path.join(webDir, 'index.wasm'), wasmRaw);
    fs.writeFileSync(path.join(webDir, 'index.pck'), pckRaw);
    fs.writeFileSync(path.join(webDir, 'index.audio.worklet.js'), workletA);
    fs.writeFileSync(path.join(webDir, 'index.audio.position.worklet.js'), workletB);

    const res = bundleSingleHtml({ webDir, slug: 'offline-demo' });
    assert.equal(res.fileName, 'offline-demo-single.html');
    assert.equal(res.strippedLinks, 3);
    assert.deepEqual(res.inlinedWorklets, ['index.audio.worklet.js', 'index.audio.position.worklet.js']);
    assert.equal(res.wasmRawBytes, wasmRaw.length);
    assert.equal(res.pckRawBytes, pckRaw.length);
    assert.ok(res.sizeBytes > 0);

    const outHtml = fs.readFileSync(res.filePath, 'utf8');
    assert.doesNotMatch(outHtml, /https?:\/\//i);
    assert.doesNotMatch(outHtml, /href=["'](?:\.\/)?index\./i);
    assert.match(outHtml, /<link rel="icon" href="data:,">/);
    assert.doesNotMatch(outHtml, /<script[^>]*\bsrc\s*=/i);

    // Verify gzip+base64 payloads round-trip bit-identically with exact data-size
    const wasmMatch = outHtml.match(/<script type="text\/plain" id="pilot2d-gz-wasm" data-size="(\d+)">([A-Za-z0-9+/=]+)<\/script>/);
    const pckMatch = outHtml.match(/<script type="text\/plain" id="pilot2d-gz-pck" data-size="(\d+)">([A-Za-z0-9+/=]+)<\/script>/);
    assert.ok(wasmMatch && pckMatch);
    assert.equal(Number(wasmMatch[1]), wasmRaw.length);
    assert.equal(Number(pckMatch[1]), pckRaw.length);
    assert.deepEqual(zlib.gunzipSync(Buffer.from(wasmMatch[2], 'base64')), wasmRaw);
    assert.deepEqual(zlib.gunzipSync(Buffer.from(pckMatch[2], 'base64')), pckRaw);

    // Verify bootstrap shim features
    assert.match(outHtml, /DecompressionStream\('gzip'\)/);
    assert.match(outHtml, /Content-Length/);
    assert.match(outHtml, /application\/wasm/);
    assert.match(outHtml, /application\/octet-stream/);
    assert.match(outHtml, /AudioWorklet\.prototype\.addModule/);
    assert.match(outHtml, /location\.protocol === 'file:'/);
    assert.match(outHtml, /Object\.defineProperty\(navigator,\s*'serviceWorker'/);

    // Verify worklet data URLs round-trip identically
    for (const [name, buf] of [['index.audio.worklet.js', workletA], ['index.audio.position.worklet.js', workletB]]) {
      const expectedDataUrl = `data:application/javascript;base64,${buf.toString('base64')}`;
      assert.ok(outHtml.includes(`"${name}":"${expectedDataUrl}"`));
    }

    // Verify zero raw </script> breakout inside the inlined index.js script block and $&/$$ preserved
    const expectedEscapedBreakout = '<\\/script><script>alert(1)<\\/script>';
    assert.ok(outHtml.includes(expectedEscapedBreakout));
    assert.equal(outHtml.includes('</script><script>alert(1)</script>'), false);
    assert.equal(outHtml.includes('</SCRIPT>'), false);
    assert.ok(outHtml.includes('<\\/SCRIPT>'));
    assert.equal(outHtml.includes('<!--x-->'), false);
    assert.ok(outHtml.includes('<\\!--x-->'));
    assert.ok(outHtml.includes('"$& $$ $\' $`"'));
    const scriptMatches = [...outHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.equal(scriptMatches.length, 4, 'Expected exactly 2 data tags + 1 shim + 1 inlined index.js');
    assert.ok(scriptMatches[3][1].includes('window.__d1Dollar'));

    // Reject missing <script src="index.js"></script>
    const noScriptDir = path.join(root, 'no-script');
    fs.mkdirSync(noScriptDir, { recursive: true });
    fs.writeFileSync(path.join(noScriptDir, 'index.html'), '<!doctype html><html><body></body></html>', 'utf8');
    fs.writeFileSync(path.join(noScriptDir, 'index.js'), '1;', 'utf8');
    fs.writeFileSync(path.join(noScriptDir, 'index.wasm'), wasmRaw);
    fs.writeFileSync(path.join(noScriptDir, 'index.pck'), pckRaw);
    assert.throws(() => bundleSingleHtml({ webDir: noScriptDir, slug: 'bad' }), (err) => err.exitCode === 2 && err.code === 'SINGLE_HTML_SCRIPT_MISSING');

    // Reject symlinked input & symlinked output leaf
    const symDir = path.join(root, 'sym-web');
    fs.mkdirSync(symDir, { recursive: true });
    fs.writeFileSync(path.join(symDir, 'index.html'), syntheticHtml, 'utf8');
    fs.symlinkSync(outsideFile, path.join(symDir, 'index.js'));
    fs.writeFileSync(path.join(symDir, 'index.wasm'), wasmRaw);
    fs.writeFileSync(path.join(symDir, 'index.pck'), pckRaw);
    assert.throws(() => bundleSingleHtml({ webDir: symDir, slug: 'sym' }), (err) => err.exitCode === 2 && err.code === 'SYMLINK_ESCAPE');

    fs.symlinkSync(outsideFile, path.join(webDir, 'evil-single.html'));
    assert.throws(() => bundleSingleHtml({ webDir, slug: 'evil' }), (err) => err.exitCode === 2 && err.code === 'SYMLINK_ESCAPE');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('D2: --single-html flag validation, dry-run output, and export-report schema checks', () => {
  const root = makeTempDir('pilot2d-d2-');
  try {
    const proj = path.join(root, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(
      path.join(proj, 'project.godot'),
      'config_version=5\n\n[application]\n\nconfig/name="Single Html Test"\n',
      'utf8',
    );

    // --single-html without web target -> exit 2 INVALID_FLAGS
    const badRes = runCli(['export', '--project', proj, '--targets', 'macos', '--single-html', '--dry-run', '--json']);
    assert.equal(badRes.status, 2);
    assert.equal(JSON.parse(badRes.stdout).error.code, 'INVALID_FLAGS');

    // --targets web --single-html --dry-run -> exit 0
    const dryRes = runCli(['export', '--project', proj, '--targets', 'web', '--single-html', '--slug', 'single-dry', '--dry-run', '--json']);
    assert.equal(dryRes.status, 0, dryRes.stdout + dryRes.stderr);
    const dryJson = JSON.parse(dryRes.stdout);
    assert.equal(dryJson.singleHtml, true);
    assert.equal(dryJson.plannedSingleHtmlFile, 'web/single-dry-single.html');

    // Schema validation for singleHtmlFile & singleHtmlBytes
    const valid = makeSampleExportReport();
    valid.targets[0].singleHtmlFile = 'web/demo-web-single.html';
    valid.targets[0].singleHtmlBytes = 524288;
    assert.equal(validateExportReport(valid).ok, true);

    const badHost = makeSampleExportReport();
    badHost.targets[0].singleHtmlFile = `${FAKE_MAC_PREFIX}/alice/demo-single.html`;
    badHost.targets[0].singleHtmlBytes = 100;
    assert.equal(validateExportReport(badHost).ok, false);

    const badTraversal = makeSampleExportReport();
    badTraversal.targets[0].singleHtmlFile = '../demo-single.html';
    assert.equal(validateExportReport(badTraversal).ok, false);

    const badNegBytes = makeSampleExportReport();
    badNegBytes.targets[0].singleHtmlBytes = -1;
    assert.equal(validateExportReport(badNegBytes).ok, false);

    const badFloatBytes = makeSampleExportReport();
    badFloatBytes.targets[0].singleHtmlBytes = 12.5;
    assert.equal(validateExportReport(badFloatBytes).ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('D3: web smoke --file validation, mutual exclusivity, symlink/ext checks, dry-run, and schema mode', async () => {
  assert.deepEqual([...ALLOWED_WEB_SMOKE_MODES], ['http', 'file']);
  assert.equal(validateWebSmokeReport(makeSampleSmokeReport({ mode: 'file' })).ok, true);
  assert.equal(validateWebSmokeReport(makeSampleSmokeReport({ mode: 'http' })).ok, true);
  assert.equal(validateWebSmokeReport(makeSampleSmokeReport({ mode: 'ftp' })).ok, false);

  const root = makeTempDir('pilot2d-d3-');
  const webDir = path.join(root, 'web');
  const singleFile = path.join(webDir, 'demo-single.html');
  const badExtFile = path.join(webDir, 'demo.txt');
  const symFile = path.join(webDir, 'sym.html');
  const outsideHtml = path.join(root, 'outside.html');
  const outDir = path.join(root, 'out');
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><canvas></canvas>', 'utf8');
  fs.writeFileSync(singleFile, '<!doctype html><canvas></canvas>', 'utf8');
  fs.writeFileSync(badExtFile, 'not html', 'utf8');
  fs.writeFileSync(outsideHtml, '<!doctype html><canvas></canvas>', 'utf8');
  fs.symlinkSync(outsideHtml, symFile);

  try {
    // Conflict & missing target -> exit 2
    assert.equal(runCli(['web', 'smoke', '--dir', webDir, '--file', singleFile, '--dry-run']).status, 2);
    assert.equal(runCli(['web', 'smoke', '--dry-run']).status, 2);
    assert.equal(runCli(['web', 'smoke', '--file', badExtFile, '--dry-run']).status, 2);
    assert.equal(runCli(['web', 'smoke', '--file', symFile, '--dry-run']).status, 2);
    assert.equal(runCli(['web', 'smoke', '--file', path.join(webDir, 'missing.html'), '--dry-run']).status, 2);

    // Valid --file --dry-run -> exit 0 with mode='file'
    const dryRes = runCli(['web', 'smoke', '--file', singleFile, '--dry-run', '--json']);
    assert.equal(dryRes.status, 0, dryRes.stdout + dryRes.stderr);
    const dryJson = JSON.parse(dryRes.stdout);
    assert.equal(dryJson.mode, 'file');
    assert.equal(dryJson.targetDirName, 'demo-single.html');
    assert.equal(dryJson.coopCoep, false);
    assert.equal(containsHostPath(JSON.stringify(dryJson)), false);

    // Injected file:// smoke run skips HTTP server and records mode: 'file'
    const richImg = createImage(64, 64, [18, 18, 22, 255]);
    fillRect(richImg, 8, 8, 24, 24, [180, 60, 60, 255]);
    fillRect(richImg, 36, 20, 20, 32, [220, 210, 180, 255]);
    let seenUrl = '';
    let seenPort = 'unset';
    const passRes = await runWebSmoke({
      htmlFile: singleFile,
      outDir,
      coopCoep: true,
      chromeProbeFn: () => ({ status: 0, stdout: 'Chrome 159.0', stderr: '' }),
      smokeRunnerImpl: async (ctx) => {
        seenUrl = ctx.url;
        seenPort = ctx.serverPort;
        return {
          bootMs: 250,
          canvasFound: true,
          canvasSize: [1280, 720],
          webglDrawCalls: 5,
          loadingOverlayHidden: true,
          pngBuffer: encodePng(richImg),
        };
      },
    });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.exitCode, 0);
    assert.equal(passRes.mode, 'file');
    assert.equal(passRes.coopCoep, false);
    assert.equal(seenPort, null);
    assert.ok(seenUrl.startsWith('file://'));
    const reportPath = path.join(outDir, 'web-smoke-report.json');
    assert.equal(containsHostPath(fs.readFileSync(reportPath, 'utf8')), false);
    assert.equal(runCli(['validate', 'web-smoke-report', reportPath, '--json']).status, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  'D4: live Godot 4.8 noir --single-html export + direct file:// Chrome 159 WebGL2 smoke + negative file:// checks',
  { skip: process.env.PILOT2D_TEST_WEB_SMOKE !== '1' },
  () => {
    const root = makeTempDir('pilot2d-d4-live-');
    const proj = path.join(root, 'demo-proj');
    const exportOut = path.join(root, 'export-out');
    const smokeOut = path.join(root, 'smoke-out');
    const negDir = path.join(root, 'neg-file');
    const negOut = path.join(root, 'neg-out');
    const stuckOut = path.join(root, 'stuck-out');
    const archiveDir = process.env.PILOT2D_ARCHIVE_P32_DIR || '';

    try {
      assert.equal(runCli(['init', proj, '--template', 'godot4-2d', '--resolution', '1280x720', '--json']).status, 0);

      // Export with --web-theme noir --slug demo-single --single-html
      const expRes = runCli([
        'export',
        '--project', proj,
        '--targets', 'web',
        '--web-theme', 'noir',
        '--slug', 'demo-single',
        '--single-html',
        '--out', exportOut,
        '--json',
      ]);
      assert.equal(expRes.status, 0, expRes.stdout + expRes.stderr);
      const expJson = JSON.parse(expRes.stdout);
      assert.equal(expJson.ok, true);

      const expReportPath = path.join(exportOut, 'export-report.json');
      const expReportText = fs.readFileSync(expReportPath, 'utf8');
      assert.equal(containsHostPath(expReportText), false);
      assert.equal(runCli(['validate', 'export-report', expReportPath, '--json']).status, 0);

      const webTarget = expJson.targets.find((t) => t.target === 'web');
      assert.equal(webTarget.singleHtmlFile, 'web/demo-single-single.html');
      assert.ok(Number.isInteger(webTarget.singleHtmlBytes) && webTarget.singleHtmlBytes > 100_000);
      assert.ok(webTarget.files.some((f) => f.path === 'web/demo-single-single.html' && f.sizeBytes === webTarget.singleHtmlBytes));

      const singleHtmlPath = path.join(exportOut, 'web', 'demo-single-single.html');
      assert.ok(fs.existsSync(singleHtmlPath));
      const singleHtmlText = fs.readFileSync(singleHtmlPath, 'utf8');
      assert.match(singleHtmlText, /data-pilot2d-theme="noir"/);
      assert.doesNotMatch(singleHtmlText, /<script[^>]*\bsrc\s*=/i);
      assert.doesNotMatch(singleHtmlText, /(?:src|href)\s*=\s*["']?https?:\/\//i);
      assert.doesNotMatch(singleHtmlText, /href=["'](?:\.\/)?index\./i);
      // Confirm our shell/shim introduces zero external URLs (Godot's own index.js only carries a passive MDN doc string)
      const htmlUrls = [...new Set(singleHtmlText.match(/https?:\/\/[^\s"'`)>,]+/gi) || [])];
      for (const u of htmlUrls) {
        assert.match(u, /^https:\/\/developer\.mozilla\.org\//i, `Unexpected external URL in single HTML: ${u}`);
      }

      // Copy ONLY the standalone HTML into an isolated temp folder to prove zero sibling dependency!
      const isolatedDir = path.join(root, 'isolated-offline');
      fs.mkdirSync(isolatedDir, { recursive: true });
      const isolatedHtmlPath = path.join(isolatedDir, 'demo-single-single.html');
      fs.copyFileSync(singleHtmlPath, isolatedHtmlPath);

      // Live headless Chrome 159 direct file:// WebGL2 smoke test on the isolated standalone HTML!
      const smokeRes = runCli([
        'web', 'smoke',
        '--file', isolatedHtmlPath,
        '--out', smokeOut,
        '--timeout-ms', '30000',
        '--settle-ms', '2000',
        '--json',
      ]);
      assert.equal(smokeRes.status, 0, smokeRes.stdout + smokeRes.stderr);
      const smokeJson = JSON.parse(smokeRes.stdout);
      assert.equal(smokeJson.ok, true);
      assert.equal(smokeJson.mode, 'file');
      assert.equal(smokeJson.targetDirName, 'demo-single-single.html');
      assert.equal(smokeJson.canvasFound, true);
      assert.ok(smokeJson.webglDrawCalls > 0, `Expected webglDrawCalls > 0, got ${smokeJson.webglDrawCalls}`);
      assert.equal(smokeJson.loadingOverlayHidden, true);
      assert.equal(smokeJson.nonBlank, true);
      assert.equal(smokeJson.consoleErrors.length, 0);
      assert.equal(smokeJson.pageErrors.length, 0);
      assert.equal(smokeJson.webglErrors.length, 0);
      assert.equal(smokeJson.httpErrors.length, 0);

      const smokeReportPath = path.join(smokeOut, 'web-smoke-report.json');
      assert.equal(containsHostPath(fs.readFileSync(smokeReportPath, 'utf8')), false);
      assert.equal(runCli(['validate', 'web-smoke-report', smokeReportPath, '--json']).status, 0);

      const shotPath = path.join(smokeOut, 'smoke-screenshot.png');
      assert.ok(fs.existsSync(shotPath) && fs.statSync(shotPath).size > 1024);

      if (archiveDir) {
        fs.mkdirSync(archiveDir, { recursive: true });
        fs.copyFileSync(expReportPath, path.join(archiveDir, 'export-report.json'));
        fs.copyFileSync(smokeReportPath, path.join(archiveDir, 'web-smoke-report.json'));
        fs.copyFileSync(shotPath, path.join(archiveDir, 'smoke-screenshot.png'));
      }

      // Negative file:// test 1: missing sibling script (ERR_FILE_NOT_FOUND) + console.error -> exit 1
      fs.mkdirSync(negDir, { recursive: true });
      const brokenSingle = path.join(negDir, 'broken-single.html');
      fs.writeFileSync(
        brokenSingle,
        '<!doctype html><html><head><script src="./does-not-exist.js"></script></head><body><script>console.error("file-mode-err");</script></body></html>',
        'utf8',
      );
      const negRes = runCli([
        'web', 'smoke',
        '--file', brokenSingle,
        '--out', negOut,
        '--timeout-ms', '8000',
        '--settle-ms', '300',
        '--json',
      ]);
      assert.equal(negRes.status, 1, negRes.stdout + negRes.stderr);
      const negJson = JSON.parse(negRes.stdout);
      assert.equal(negJson.ok, false);
      assert.equal(negJson.mode, 'file');
      assert.ok(negJson.consoleErrors.some((e) => e.includes('file-mode-err')));
      assert.ok(negJson.httpErrors.some((e) => /ERR_FILE_NOT_FOUND/i.test(e.reason || '')));
      assert.equal(containsHostPath(fs.readFileSync(path.join(negOut, 'web-smoke-report.json'), 'utf8')), false);

      // Negative file:// test 2: stuck at 14% loading overlay -> exit 1
      const stuckSingle = path.join(negDir, 'stuck-single.html');
      fs.writeFileSync(
        stuckSingle,
        [
          '<!doctype html><html><head><meta charset="utf-8"><style>',
          'html,body{margin:0;height:100%;background:#111318;overflow:hidden}',
          'canvas{width:1280px;height:720px;display:block}',
          '#status{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:#19161b;color:#e8e0d0}',
          '#bar{width:280px;height:8px;background:#231e21}#fill{width:14%;height:100%;background:#a63a3a}',
          '</style></head><body>',
          '<canvas id="canvas" width="1280" height="720"></canvas>',
          '<div id="status"><div>14%</div><div id="bar"><div id="fill"></div></div></div>',
          '</body></html>',
        ].join('\n'),
        'utf8',
      );
      const stuckRes = runCli([
        'web', 'smoke',
        '--file', stuckSingle,
        '--out', stuckOut,
        '--timeout-ms', '4000',
        '--settle-ms', '200',
        '--json',
      ]);
      assert.equal(stuckRes.status, 1, stuckRes.stdout + stuckRes.stderr);
      const stuckJson = JSON.parse(stuckRes.stdout);
      assert.equal(stuckJson.ok, false);
      assert.equal(stuckJson.mode, 'file');
      assert.equal(stuckJson.loadingOverlayHidden, false);
      assert.equal(stuckJson.webglDrawCalls, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test('P1-1 & P2-1..P2-4 regression: false-PASS prevention, zip sweep exclusion, commented script tag, fetch shim guards, and path redaction', async () => {
  const root = makeTempDir('pilot2d-p32-rework-');
  const proj = path.join(root, 'proj');
  const outFail = path.join(root, 'out-fail');
  const outReexport = path.join(root, 'out-reexport');
  const fakeHome = path.join(root, 'fake-home');
  const outsideFile = path.join(root, 'outside.html');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(path.join(proj, '.godot', 'imported'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.godot', 'global_script_class_cache.cfg'), '', 'utf8');
  fs.writeFileSync(
    path.join(proj, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Rework Test"\n',
    'utf8',
  );
  fs.writeFileSync(outsideFile, 'outside', 'utf8');

  // Fake export templates so exportGodot4Project runs without real Godot
  const mockEnv = {
    ...process.env,
    PATH: process.env.PATH,
    XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
  };
  const tplDir = resolveExportTemplatesDir({ homeDir: fakeHome, env: mockEnv });
  fs.mkdirSync(tplDir, { recursive: true });
  for (const name of [
    'web_nothreads_debug.zip',
    'web_nothreads_release.zip',
    'macos.zip',
    'windows_release_x86_64.exe',
    'ios.zip',
    'android_release.apk',
    'android_debug.apk',
    'version.txt',
  ]) {
    fs.writeFileSync(path.join(tplDir, name), name === 'version.txt' ? '4.8.stable\n' : 'tpl', 'utf8');
  }

  const wasmMagic = Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d]), Buffer.alloc(64, 1)]);
  const pckMagic = buildSyntheticPck({ version: 4, flags: 2, entries: [{ path: 'main.gdc', size: 16 }] });
  const makeMockExec = () => (bin, args, opts) => {
    if (args.includes('--version')) {
      return { status: 0, stdout: '4.8.stable.official.mock\n', stderr: '' };
    }
    if (args.includes('--export-release') || args.includes('--export-debug')) {
      const outHtml = args[args.length - 1];
      const wDir = path.dirname(outHtml);
      fs.mkdirSync(wDir, { recursive: true });
      fs.writeFileSync(outHtml, '<!doctype html><html><body><script src="./index.js"></script></body></html>', 'utf8');
      fs.writeFileSync(path.join(wDir, 'index.js'), 'window.__ok = true;', 'utf8');
      fs.writeFileSync(path.join(wDir, 'index.wasm'), wasmMagic);
      fs.writeFileSync(path.join(wDir, 'index.pck'), pckMagic);
      return { status: 0, stdout: '', stderr: '' };
    }
    if (bin === 'zip') {
      return spawnSync('zip', args, { cwd: opts?.cwd, encoding: 'utf8' });
    }
    return { status: 1, stdout: '', stderr: 'unexpected mock call' };
  };

  try {
    // P1-1: symlinked <slug>-single.html causes bundleSingleHtml() to throw -> MUST fail closed (ok: false, exitCode: 1, status: 'failed')
    const failWebDir = path.join(outFail, 'web');
    fs.mkdirSync(failWebDir, { recursive: true });
    fs.symlinkSync(outsideFile, path.join(failWebDir, 'rework-slug-single.html'));

    const failRes = exportGodot4Project({
      projectDir: proj,
      targets: 'web',
      outDir: outFail,
      slug: 'rework-slug',
      singleHtml: true,
      godotBin: 'godot-mock',
      homeDir: fakeHome,
      env: mockEnv,
      execFileImpl: makeMockExec(),
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 1);
    const failTarget = failRes.targets.find((t) => t.target === 'web');
    assert.equal(failTarget.status, 'failed');
    assert.equal(failTarget.artifactPath, null);
    assert.equal(failTarget.singleHtmlFile, undefined);
    assert.ok(failTarget.errors.length > 0);
    assert.equal(containsHostPath(fs.readFileSync(path.join(outFail, 'export-report.json'), 'utf8')), false);
    assert.equal(validateExportReport(JSON.parse(fs.readFileSync(path.join(outFail, 'export-report.json'), 'utf8'))).ok, true);

    // P2-1: re-exporting into existing web/ dir with stale *-single.html NEVER sweeps it into <slug>-web.zip
    const reWebDir = path.join(outReexport, 'web');
    fs.mkdirSync(reWebDir, { recursive: true });
    fs.writeFileSync(path.join(reWebDir, 'rework-slug-single.html'), 'stale1', 'utf8');
    fs.writeFileSync(path.join(reWebDir, 'other-single.html'), 'stale2', 'utf8');

    const okRes = exportGodot4Project({
      projectDir: proj,
      targets: 'web',
      outDir: outReexport,
      slug: 'rework-slug',
      singleHtml: true,
      godotBin: 'godot-mock',
      homeDir: fakeHome,
      env: mockEnv,
      execFileImpl: makeMockExec(),
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.exitCode, 0);
    const zipEntries = inspectZipEntriesSafe(path.join(reWebDir, 'rework-slug-web.zip')).map((e) => e.name);
    assert.equal(zipEntries.includes('rework-slug-single.html'), false);
    assert.equal(zipEntries.includes('other-single.html'), false);
    assert.ok(zipEntries.includes('index.html'));
    assert.ok(zipEntries.includes('index.wasm'));
    assert.ok(zipEntries.includes('index.pck'));

    // P2-2: commented-out <script src="index.js"> is skipped; real tag is replaced; unclosed comment fails cleanly
    const commentDir = path.join(root, 'comment-web');
    fs.mkdirSync(commentDir, { recursive: true });
    fs.writeFileSync(
      path.join(commentDir, 'index.html'),
      '<!doctype html><html><body><!-- <script src="index.js"></script> -->\n<script src="./index.js"></script></body></html>',
      'utf8',
    );
    fs.writeFileSync(path.join(commentDir, 'index.js'), 'window.__real = 42;', 'utf8');
    fs.writeFileSync(path.join(commentDir, 'index.wasm'), wasmMagic);
    fs.writeFileSync(path.join(commentDir, 'index.pck'), pckMagic);
    const commentBundled = bundleSingleHtml({ webDir: commentDir, slug: 'comment-ok' });
    const commentOut = fs.readFileSync(commentBundled.filePath, 'utf8');
    assert.ok(commentOut.includes('<!-- <script src="index.js"></script> -->'));
    assert.doesNotMatch(commentOut, /<script src="\.\/index\.js"><\/script>/);
    assert.ok(commentOut.includes('window.__real = 42;'));

    fs.writeFileSync(
      path.join(commentDir, 'index.html'),
      '<!doctype html><html><body><!-- <script src="index.js"></script>',
      'utf8',
    );
    assert.throws(
      () => bundleSingleHtml({ webDir: commentDir, slug: 'comment-bad' }),
      (err) => err.exitCode === 2 && err.code === 'SINGLE_HTML_SCRIPT_MISSING',
    );

    // P2-3: file:// host check and init.method precedence / non-GET pass-through in shim
    assert.match(commentOut, /resolved\.protocol === 'file:' && resolved\.host === location\.host/);
    assert.match(commentOut, /init && typeof init\.method === 'string'/);
    assert.match(commentOut, /if \(upperMethod === 'HEAD'\)/);
    assert.match(commentOut, /if \(upperMethod !== 'GET'\)/);

    // P2-4: ENOTDIR / IO_ERROR and percent-encoded file:// path redaction
    const notDirChild = path.join(outsideFile, 'child.html');
    await assert.rejects(
      () => runWebSmoke({ htmlFile: notDirChild, dryRun: true }),
      (err) => err.exitCode === 2 && err.code === 'IO_ERROR' && !err.message.includes(root) && !containsHostPath(err.message),
    );
    const webSmokeOut = path.join(root, 'p24-out');
    const spacedDir = path.join(root, 'dir with spaces');
    fs.mkdirSync(spacedDir, { recursive: true });
    const spacedHtml = path.join(spacedDir, 'demo-single.html');
    fs.writeFileSync(spacedHtml, '<!doctype html><html><body></body></html>', 'utf8');
    const encodedPathErr = `Failed at file://${encodeURI(spacedDir)}/missing.js`;
    const p24Res = await runWebSmoke({
      htmlFile: spacedHtml,
      outDir: webSmokeOut,
      chromeProbeFn: () => ({ status: 0, stdout: 'Chrome 159.0', stderr: '' }),
      smokeRunnerImpl: async () => ({
        bootMs: 50,
        canvasFound: false,
        webglDrawCalls: 0,
        loadingOverlayHidden: false,
        consoleErrors: [encodedPathErr],
      }),
    });
    assert.equal(p24Res.ok, false);
    assert.equal(p24Res.consoleErrors[0].includes('dir with spaces'), false);
    assert.equal(p24Res.consoleErrors[0].includes('dir%20with%20spaces'), false);
    assert.equal(containsHostPath(JSON.stringify(p24Res)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P83-A3: branded web shells (default, minimal, noir) guard programmatic canvas.focus() with userActivation.hasBeenActive', () => {
  for (const theme of ALLOWED_WEB_THEMES) {
    const html = buildBrandedWebShellHtml({ theme, title: `Theme ${theme}` });
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.ok(scripts.length >= 2, `Expected inline bootstrap script for theme ${theme}`);
    const body = scripts[scripts.length - 1][1]
      .replace('$GODOT_CONFIG', '{ focusCanvas: true, persistentPaths: ["/user"] }')
      .replace('$GODOT_THREADS_ENABLED', 'false');

    const runShell = (userActivation) => {
      let nativeFocusCalls = 0;
      let seenConfig = null;
      const listeners = new Map();
      const canvas = {
        focus() {
          nativeFocusCalls += 1;
          return 'focused';
        },
        addEventListener(type, fn) {
          listeners.set(type, fn);
        },
      };
      const elMap = {
        canvas,
        status: { classList: { add() {} } },
        'status-progress-bar': { classList: { add() {}, remove() {} }, setAttribute() {}, style: {} },
        'status-progress-fill': { style: {} },
        'status-caption': { textContent: '' },
        'status-notice': { textContent: '', classList: { add() {} } },
      };
      function FakeEngine(cfg) {
        seenConfig = cfg;
      }
      FakeEngine.getMissingFeatures = () => [];
      FakeEngine.prototype.startGame = () => Promise.resolve();

      const sandbox = {
        window: { __pilot2dOpaqueOrigin: true },
        document: { getElementById: (id) => elMap[id] ?? null },
        navigator: userActivation === undefined ? {} : { userActivation },
        Engine: FakeEngine,
        console,
        Promise,
      };
      vm.createContext(sandbox);
      new vm.Script(body).runInContext(sandbox);
      return {
        canvas,
        listeners,
        getNativeFocusCalls: () => nativeFocusCalls,
        getSeenConfig: () => seenConfig,
      };
    };

    // Before activation: programmatic focus skipped & focusCanvas disabled; pointerdown still focuses
    const pre = runShell({ hasBeenActive: false, isActive: false });
    assert.equal(pre.getSeenConfig().focusCanvas, false, `${theme}: focusCanvas must be disabled before activation`);
    pre.canvas.focus();
    assert.equal(pre.getNativeFocusCalls(), 0, `${theme}: canvas.focus() must be skipped before activation`);
    assert.ok(pre.listeners.has('pointerdown'), `${theme}: expected pointerdown focus handler`);
    pre.listeners.get('pointerdown')();
    assert.equal(pre.getNativeFocusCalls(), 1, `${theme}: explicit pointerdown must focus canvas`);

    // After activation (even when transient isActive expired): programmatic focus allowed
    const post = runShell({ hasBeenActive: true, isActive: false });
    assert.equal(post.getSeenConfig().focusCanvas, true, `${theme}: focusCanvas stays true after activation`);
    assert.equal(post.canvas.focus(), 'focused', `${theme}: canvas.focus() must succeed after hasBeenActive`);
    assert.equal(post.getNativeFocusCalls(), 1);
  }
});
