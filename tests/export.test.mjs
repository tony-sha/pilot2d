import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  assertHeadlessGodotArgs,
  buildExportPresetsCfg,
  computeVersionCode,
  DEFAULT_EXCLUDE_FILTER,
  DEFAULT_INCLUDE_FILTER,
  EXPORT_REPORT_SCHEMA_URI,
  exportGodot4Project,
  inspectZipEntriesSafe,
  parseExportTargets,
  parseGodotTemplateVersion,
  probeExportToolchain,
  redactHomePath,
  resolveExportTemplatesDir,
  resolveTemplatesDownloadUrl,
  validateAppId,
  validateAppVersion,
  validateExportReport,
  validateTemplatesUrl,
  verifyWindowsArtifact,
} from '../src/index.mjs';
import {
  inspectMachOArchitectures,
  parseMachOArchitectures,
  verifyMacosArtifact,
} from '../src/export/godot4-export.mjs';

const BIN = path.resolve('bin/pilot2d.mjs');
const FAKE_MAC_PREFIX = '/' + 'Users';
const FAKE_HOST_PATH = `${FAKE_MAC_PREFIX}/alice/project/dist/app.zip`;

function runCli(args, env = process.env) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env });
}

function makeTempDir(prefix = 'pilot2d-export-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildMinimalZip(entries) {
  // Build valid uncompressed (store) ZIP32 archive in pure Node for zip-slip testing
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const { name, content = '', unixMode = 0o100644, creatorOs = 3 } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // store
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14); // crc32 ignored by central dir inspector
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((creatorOs << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(dataBuf.length, 20);
    cd.writeUInt32LE(dataBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE((unixMode << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);

    localParts.push(local, dataBuf);
    cdParts.push(cd);
    offset += local.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeSampleValidReport() {
  return {
    $schema: EXPORT_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    projectSlug: 'demo-game',
    appName: 'Demo Game',
    appId: 'com.example.demogame',
    version: '1.2.3',
    mode: 'release',
    godotVersion: '4.8.stable.official.6b1d9928d',
    templatesVersion: '4.8.stable',
    createdAt: '2026-12-28T08:00:00.000Z',
    durationMs: 1234,
    ok: true,
    targets: [
      {
        target: 'web',
        status: 'passed',
        artifactType: 'web-bundle',
        artifactPath: 'web/demo-game-web.zip',
        sha256: 'a'.repeat(64),
        sizeBytes: 2048,
        durationMs: 300,
        signed: false,
        signMode: 'none',
        files: [{ path: 'web/demo-game-web.zip', sizeBytes: 2048, sha256: 'a'.repeat(64) }],
        verification: { indexHtml: true, wasmMagicOk: true, pckMagicOk: true, zipValid: true },
        warnings: [],
        errors: [],
        notes: ['Single-threaded WebGL2 bundle.'],
      },
    ],
    warnings: [],
    errors: [],
    notes: [],
  };
}

function makeMockProject(tmpDir) {
  const projDir = path.join(tmpDir, 'demo-proj');
  fs.mkdirSync(path.join(projDir, '.godot', 'imported'), { recursive: true });
  fs.writeFileSync(path.join(projDir, '.godot', 'global_script_class_cache.cfg'), 'list=[]\n', 'utf8');
  fs.writeFileSync(
    path.join(projDir, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Demo Game"\n',
    'utf8',
  );
  return projDir;
}

function makeMockTemplates(homeDir, env = {}) {
  const dir = resolveExportTemplatesDir({ homeDir, env });
  fs.mkdirSync(dir, { recursive: true });
  for (const f of [
    'web_nothreads_release.zip',
    'macos.zip',
    'windows_release_x86_64.exe',
    'ios.zip',
    'android_release.apk',
    'android_debug.apk',
  ]) {
    fs.writeFileSync(path.join(dir, f), 'stub', 'utf8');
  }
  return dir;
}

test('validateAppId and validateAppVersion accept valid values and reject invalid ones', () => {
  assert.equal(validateAppId('com.example.game'), 'com.example.game');
  assert.equal(validateAppId('com.pilot2d.look-here'), 'com.pilot2d.look-here');
  assert.equal(validateAppId('org.pilot2d.demo_app2'), 'org.pilot2d.demo_app2');
  assert.throws(() => validateAppId('single'), { code: 'INVALID_APP_ID' });
  assert.throws(() => validateAppId('com.example.bad-'), { code: 'INVALID_APP_ID' });
  assert.throws(() => validateAppId('com.example.-bad'), { code: 'INVALID_APP_ID' });
  assert.throws(() => validateAppId('com.example.bad$id'), { code: 'INVALID_APP_ID' });
  assert.throws(() => validateAppId('1com.example.game'), { code: 'INVALID_APP_ID' });

  assert.equal(validateAppVersion('1.0'), '1.0');
  assert.equal(validateAppVersion('1.2.3'), '1.2.3');
  assert.equal(validateAppVersion('1.2.3.4'), '1.2.3.4');
  assert.equal(computeVersionCode('1.2.3'), 10203);
  assert.throws(() => validateAppVersion('1'), { code: 'INVALID_APP_VERSION' });
  assert.throws(() => validateAppVersion('1.2.3-beta'), { code: 'INVALID_APP_VERSION' });
});

test('validateExportReport validates schema, rejects unknown keys, pollution, and host paths', () => {
  const valid = makeSampleValidReport();
  assert.equal(validateExportReport(valid).ok, true);

  const badUnknown = { ...valid, unexpectedField: 1 };
  assert.equal(validateExportReport(badUnknown).ok, false);

  const polluted = JSON.parse('{"schemaVersion":1,"__proto__":{"polluted":true}}');
  assert.equal(validateExportReport(polluted).ok, false);

  const badDup = {
    ...valid,
    targets: [valid.targets[0], { ...valid.targets[0] }],
  };
  assert.equal(validateExportReport(badDup).ok, false);

  const badHostArtifact = {
    ...valid,
    targets: [{ ...valid.targets[0], artifactPath: FAKE_HOST_PATH }],
  };
  assert.equal(validateExportReport(badHostArtifact).ok, false);

  const badHostNote = {
    ...valid,
    targets: [{ ...valid.targets[0], notes: [`Saved to ${FAKE_HOST_PATH}`] }],
  };
  assert.equal(validateExportReport(badHostNote).ok, false);

  const badHostWarning = { ...valid, warnings: [`See C:\\temp\\out.log`] };
  assert.equal(validateExportReport(badHostWarning).ok, false);

  const tmp = makeTempDir();
  try {
    const okPath = path.join(tmp, 'ok.json');
    const badPath = path.join(tmp, 'bad.json');
    fs.writeFileSync(okPath, JSON.stringify(valid), 'utf8');
    fs.writeFileSync(badPath, JSON.stringify(badHostArtifact), 'utf8');

    const okRes = runCli(['validate', 'export-report', okPath, '--json']);
    assert.equal(okRes.status, 0);
    assert.equal(JSON.parse(okRes.stdout).ok, true);

    const badRes = runCli(['validate', 'export-report', badPath, '--json']);
    assert.equal(badRes.status, 1);
    assert.equal(JSON.parse(badRes.stdout).ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('parseExportTargets and buildExportPresetsCfg handle all 5 targets and reject injection', () => {
  assert.deepEqual(parseExportTargets('all'), ['web', 'macos', 'windows', 'ios', 'android']);
  assert.deepEqual(parseExportTargets('web, macos,web,ios'), ['web', 'macos', 'ios']);
  assert.throws(() => parseExportTargets(''), { code: 'INVALID_TARGET' });
  assert.throws(() => parseExportTargets('web,switch'), { code: 'INVALID_TARGET' });

  const cfg = buildExportPresetsCfg({
    targets: ['web', 'macos', 'windows', 'ios', 'android'],
    appName: 'Pilot Demo',
    appId: 'com.pilot2d.demo',
    version: '1.0.0',
    appleTeamId: 'ABCDE12345',
    androidKeyAlias: 'release_key',
  });
  assert.match(cfg, /name="Pilot2D Web"/);
  assert.match(cfg, /variant\/thread_support=false/);
  assert.match(cfg, /name="Pilot2D macOS"/);
  assert.match(cfg, /binary_format\/architecture="universal"/);
  assert.match(cfg, /name="Pilot2D Windows"/);
  assert.match(cfg, /binary_format\/architecture="x86_64"/);
  assert.match(cfg, /name="Pilot2D iOS"/);
  assert.match(cfg, /application\/export_project_only=true/);
  assert.match(cfg, /name="Pilot2D Android"/);
  assert.match(cfg, /architectures\/arm64-v8a=true/);
  assert.match(cfg, /keystore\/release_password=""/);

  assert.throws(() => buildExportPresetsCfg({ targets: ['web'], appName: 'Bad\n[injected]' }), {
    code: 'INVALID_PRESET_VALUE',
  });
  assert.throws(() => buildExportPresetsCfg({ targets: ['web'], appName: 'Bad"Name' }), {
    code: 'INVALID_PRESET_VALUE',
  });
  assert.throws(() => buildExportPresetsCfg({ targets: ['ios'], appleTeamId: 'bad-team!' }), {
    code: 'INVALID_APPLE_TEAM_ID',
  });
  assert.throws(() => buildExportPresetsCfg({ targets: ['macos'], appleSignIdentity: 'bad"id\n' }), {
    code: 'INVALID_SIGN_IDENTITY',
  });
  assert.throws(() => buildExportPresetsCfg({ targets: ['android'], androidKeyAlias: 'bad;alias' }), {
    code: 'INVALID_KEY_ALIAS',
  });
});

test('validateTemplatesUrl enforces strict HTTPS allowlist and inspectZipEntriesSafe blocks zip-slip and symlinks', () => {
  assert.ok(
    validateTemplatesUrl(
      'https://github.com/godotengine/godot/releases/download/4.8-stable/Godot_v4.8-stable_export_templates.tpz',
    ),
  );
  assert.throws(
    () => validateTemplatesUrl('http://github.com/godotengine/godot/releases/download/4.8-stable/t.tpz'),
    { code: 'INVALID_URL' },
  );
  assert.throws(
    () => validateTemplatesUrl('https://evil.example.com/templates.tpz'),
    { code: 'DISALLOWED_HOST' },
  );
  assert.throws(
    () => validateTemplatesUrl('https://github.com/org/repo;rm%20-rf'),
    { code: 'INVALID_URL' },
  );
  assert.throws(
    () => validateTemplatesUrl('https://user:pass@github.com/org/repo/t.tpz'),
    { code: 'INVALID_URL' },
  );

  assert.equal(parseGodotTemplateVersion('4.8.stable.official.6b1d9928d'), '4.8.stable');
  assert.equal(redactHomePath(`${FAKE_MAC_PREFIX}/alice/foo`, `${FAKE_MAC_PREFIX}/alice`), '~/foo');

  // Verify probeExportToolchain emits buildToolsVersions and actionable sdkmanager hint when 36.1.0 is absent
  const probeTmp = makeTempDir('pilot2d-probe-');
  try {
    const fakeSdk = path.join(probeTmp, 'sdk');
    fs.mkdirSync(path.join(fakeSdk, 'build-tools', '35.0.0'), { recursive: true });
    fs.writeFileSync(path.join(fakeSdk, 'build-tools', '35.0.0', 'apksigner'), '', 'utf8');
    fs.mkdirSync(path.join(fakeSdk, 'platforms', 'android-35'), { recursive: true });
    const probed = probeExportToolchain({
      androidSdk: fakeSdk,
      homeDir: probeTmp,
      env: {},
      execFileImpl: (bin) =>
        bin === 'godot' || bin.endsWith('Godot')
          ? { status: 0, stdout: '4.8.stable.official.6b1d9928d\n', stderr: '' }
          : { status: 1, stdout: '', stderr: '' },
    });
    assert.deepEqual(probed.android.buildToolsVersions, ['35.0.0']);
    assert.ok(probed.android.missingPackages.includes('build-tools;36.1.0'));
    assert.ok(probed.android.missingPackages.includes('platforms;android-36'));
    assert.match(probed.android.installHint, /sdkmanager.*build-tools;36\.1\.0/);
  } finally {
    fs.rmSync(probeTmp, { recursive: true, force: true });
  }

  const tmp = makeTempDir();
  try {
    const goodZip = path.join(tmp, 'good.zip');
    fs.writeFileSync(goodZip, buildMinimalZip([{ name: 'templates/version.txt', content: '4.8.stable' }]));
    const goodEntries = inspectZipEntriesSafe(goodZip);
    assert.equal(goodEntries.length, 1);

    for (const [label, entry] of [
      ['traversal', { name: '../evil.txt', content: 'x' }],
      ['nested-traversal', { name: 'templates/../../evil.txt', content: 'x' }],
      ['absolute', { name: '/etc/passwd', content: 'x' }],
      ['backslash', { name: 'templates\\..\\evil.txt', content: 'x' }],
      ['symlink', { name: 'templates/link', content: '/etc/passwd', unixMode: 0o120777 }],
    ]) {
      const zPath = path.join(tmp, `${label}.zip`);
      fs.writeFileSync(zPath, buildMinimalZip([entry]));
      assert.throws(() => inspectZipEntriesSafe(zPath), { code: 'UNSAFE_ARCHIVE' }, label);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI dry-run, status, doctor exportToolchain, password-in-argv ban, and symlink guards', () => {
  const tmp = makeTempDir();
  try {
    const projDir = makeMockProject(tmp);

    const status = runCli(['templates', 'status', '--json']);
    assert.equal(status.status, 0);
    const statusJson = JSON.parse(status.stdout);
    assert.equal(typeof statusJson.templatesReady, 'boolean');
    assert.equal(status.stdout.includes(FAKE_MAC_PREFIX + '/'), false);

    const doc = runCli(['doctor', '--json']);
    assert.equal(doc.status, 0);
    const docJson = JSON.parse(doc.stdout);
    assert.ok(docJson.exportToolchain);
    assert.equal(JSON.stringify(docJson.exportToolchain).includes(FAKE_MAC_PREFIX + '/'), false);

    const tmplDry = runCli(['templates', 'install', '--dry-run', '--json']);
    assert.equal(tmplDry.status, 0);
    assert.equal(JSON.parse(tmplDry.stdout).executed, false);

    const tmplBad = runCli(['templates', 'install', '--templates-url', 'https://evil.example.com/a.tpz', '--dry-run', '--json']);
    assert.equal(tmplBad.status, 2);

    const expDry = runCli(['export', '--project', projDir, '--targets', 'all', '--out', path.join(tmp, 'dist'), '--dry-run', '--json']);
    assert.equal(expDry.status, 0);
    const expDryJson = JSON.parse(expDry.stdout);
    assert.equal(expDryJson.executed, false);
    assert.deepEqual(expDryJson.targets, ['web', 'macos', 'windows', 'ios', 'android']);
    for (const cmd of expDryJson.plannedCommands) {
      assert.ok(cmd.includes('--headless'));
      assert.ok(cmd.includes('--audio-driver'));
      assert.ok(cmd.includes('Dummy'));
    }

    // Password CLI flags MUST be rejected
    const pwRes = runCli([
      'export', '--project', projDir, '--targets', 'android', '--android-keystore-pass', 'secret', '--json',
    ]);
    assert.equal(pwRes.status, 2);
    assert.equal(JSON.parse(pwRes.stdout).error.code, 'SECRET_IN_ARGV');

    // Symlinked export_presets.cfg MUST be rejected
    const symProj = makeMockProject(path.join(tmp, 'sym'));
    fs.symlinkSync(path.join(tmp, 'target.cfg'), path.join(symProj, 'export_presets.cfg'));
    const symPresetRes = runCli(['export', '--project', symProj, '--targets', 'web', '--dry-run', '--json']);
    assert.equal(symPresetRes.status, 2);
    assert.equal(JSON.parse(symPresetRes.stdout).error.code, 'SYMLINK_ESCAPE');

    // Symlinked --out MUST be rejected
    const realOut = path.join(tmp, 'real-out');
    const symOut = path.join(tmp, 'sym-out');
    fs.mkdirSync(realOut, { recursive: true });
    fs.symlinkSync(realOut, symOut);
    const symOutRes = runCli(['export', '--project', projDir, '--targets', 'web', '--out', symOut, '--dry-run', '--json']);
    assert.equal(symOutRes.status, 2);
    assert.equal(JSON.parse(symOutRes.stdout).error.code, 'SYMLINK_ESCAPE');

    // Headless guard
    assert.throws(() => assertHeadlessGodotArgs(['--path', '.']), { code: 'HEADLESS_REQUIRED' });
    assert.throws(() => assertHeadlessGodotArgs(['--headless', '--path', '.']), { code: 'HEADLESS_REQUIRED' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('mock-runner full 5-target export restores export_presets.cfg and keeps passwords out of argv', () => {
  const tmp = makeTempDir();
  try {
    const fakeHome = path.join(tmp, 'home');
    const fakeJava = path.join(tmp, 'jdk');
    const fakeSdk = path.join(tmp, 'sdk');
    const outDir = path.join(tmp, 'out');
    const projDir = makeMockProject(tmp);
    const originalPresets = '; original user presets\n';
    fs.writeFileSync(path.join(projDir, 'export_presets.cfg'), originalPresets, 'utf8');

    const mockEnv = {
      PATH: process.env.PATH || '',
      XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
    };
    makeMockTemplates(fakeHome, mockEnv);
    fs.mkdirSync(path.join(fakeJava, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(fakeJava, 'bin', 'java'), '#!/bin/sh\n', 'utf8');
    fs.writeFileSync(path.join(fakeJava, 'bin', 'keytool'), '#!/bin/sh\n', 'utf8');
    fs.mkdirSync(path.join(fakeSdk, 'build-tools', '35.0.0'), { recursive: true });
    fs.writeFileSync(path.join(fakeSdk, 'build-tools', '35.0.0', 'apksigner'), '#!/bin/sh\n', 'utf8');
    fs.mkdirSync(path.join(fakeSdk, 'platforms', 'android-35'), { recursive: true });
    const fakeGodot = path.join(tmp, 'godot');
    fs.writeFileSync(fakeGodot, '#!/bin/sh\n', 'utf8');
    const fakeKs = path.join(fakeHome, '.cache', 'pilot2d', 'android-debug.keystore');
    fs.mkdirSync(path.dirname(fakeKs), { recursive: true });
    fs.writeFileSync(fakeKs, 'ks', 'utf8');

    const invocations = [];
    const mockExec = (bin, args, opts = {}) => {
      invocations.push({ bin, args, envKeys: Object.keys(opts.env || {}) });
      if (bin === fakeGodot && args.includes('--version')) {
        return { status: 0, stdout: '4.8.stable.official.6b1d9928d\n', stderr: '' };
      }
      if (bin === path.join(fakeJava, 'bin', 'java')) {
        return { status: 0, stdout: '', stderr: 'openjdk version "17.0.21" 2026-10-20\n' };
      }
      if (bin === fakeGodot) {
        assert.ok(args.includes('--headless'), 'Godot must always run headless');
        assert.ok(args.includes('--audio-driver') && args.includes('Dummy'), 'Godot must use Dummy audio');
        const outFile = args[args.length - 1];
        if (args.includes('Pilot2D Web')) {
          const d = path.dirname(outFile);
          fs.writeFileSync(outFile, '<html></html>', 'utf8');
          fs.writeFileSync(path.join(d, 'index.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
          fs.writeFileSync(path.join(d, 'index.pck'), Buffer.from('GDPC1234'));
          fs.writeFileSync(path.join(d, 'index.js'), '// js', 'utf8');
          return { status: 0, stdout: '', stderr: '' };
        }
        if (args.includes('Pilot2D macOS')) {
          const macZip = buildMinimalZip([
            { name: 'Demo.app/Contents/MacOS/Demo', content: 'macho' },
            { name: 'Demo.app/Contents/Info.plist', content: '<plist/>' },
          ]);
          fs.writeFileSync(outFile, macZip);
          return { status: 0, stdout: '', stderr: '' };
        }
        if (args.includes('Pilot2D Windows')) {
          const pe = Buffer.alloc(128);
          pe.write('MZ', 0, 'ascii');
          pe.writeUInt32LE(64, 0x3c);
          pe.write('PE\0\0', 64, 'ascii');
          pe.writeUInt16LE(0x8664, 68);
          fs.writeFileSync(outFile, pe);
          fs.writeFileSync(outFile.replace(/\.exe$/, '.pck'), Buffer.from('GDPC1234'));
          return { status: 0, stdout: '', stderr: '' };
        }
        if (args.includes('Pilot2D iOS')) {
          fs.mkdirSync(outFile, { recursive: true });
          fs.writeFileSync(path.join(outFile, 'project.pbxproj'), '// pbx', 'utf8');
          fs.writeFileSync(path.join(path.dirname(outFile), 'demo-game.pck'), Buffer.from('GDPC1234'));
          return { status: 0, stdout: '', stderr: '' };
        }
        if (args.includes('Pilot2D Android')) {
          const apk = buildMinimalZip([
            { name: 'AndroidManifest.xml', content: 'manifest' },
            { name: 'classes.dex', content: 'dex' },
            { name: 'lib/arm64-v8a/libgodot_android.so', content: 'so' },
          ]);
          fs.writeFileSync(outFile, apk);
          return { status: 0, stdout: '', stderr: '' };
        }
      }
      if (bin === 'zip') {
        const zipOut = args[1];
        const entryNames = args.slice(2);
        const files = entryNames.map((n) => ({ name: n, content: fs.readFileSync(path.join(opts.cwd, n)) }));
        fs.writeFileSync(zipOut, buildMinimalZip(files));
        return { status: 0, stdout: '', stderr: '' };
      }
      if (bin === 'unzip') {
        const dest = args[args.indexOf('-d') + 1];
        fs.mkdirSync(path.join(dest, 'Demo.app', 'Contents', 'MacOS'), { recursive: true });
        // Emit a real universal 32-bit fat Mach-O header (0xCAFEBABE, x86_64 + arm64)
        const fat = Buffer.alloc(8 + 20 * 2);
        fat.writeUInt32BE(0xcafebabe, 0);
        fat.writeUInt32BE(2, 4);
        fat.writeUInt32BE(0x01000007, 8); // x86_64
        fat.writeUInt32BE(0x0100000c, 28); // arm64
        fs.writeFileSync(path.join(dest, 'Demo.app', 'Contents', 'MacOS', 'Demo'), fat);
        return { status: 0, stdout: '', stderr: '' };
      }
      if (bin === 'lipo') {
        return { status: 1, stdout: '', stderr: 'Xcode license not accepted (must not be called)' };
      }
      if (bin === 'codesign') {
        return { status: 0, stdout: '', stderr: '' };
      }
      if (bin === path.join(fakeSdk, 'build-tools', '35.0.0', 'apksigner')) {
        return { status: 0, stdout: 'Verifies\n', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: `unexpected bin ${bin}` };
    };

    const res = exportGodot4Project({
      projectDir: projDir,
      targets: 'all',
      outDir,
      godotBin: fakeGodot,
      javaHome: fakeJava,
      androidSdk: fakeSdk,
      noIosSimBuild: true,
      homeDir: fakeHome,
      env: mockEnv,
      execFileImpl: mockExec,
    });

    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.equal(res.targets.length, 5);
    assert.ok(res.targets.every((t) => t.status === 'passed'));
    // Original export_presets.cfg restored byte-for-byte
    assert.equal(fs.readFileSync(path.join(projDir, 'export_presets.cfg'), 'utf8'), originalPresets);
    // Passwords never appear in argv
    for (const inv of invocations) {
      assert.equal(inv.args.includes('android'), false);
    }
    const reportText = fs.readFileSync(path.join(outDir, 'export-report.json'), 'utf8');
    assert.equal(validateExportReport(JSON.parse(reportText)).ok, true);
    assert.equal(reportText.includes(FAKE_MAC_PREFIX + '/'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-1: secret passwords scrubbed in diagnostics, stripped from non-Android envs, and keyPass does not overwrite keystorePass', () => {
  const tmp = makeTempDir('pilot2d-p01-');
  try {
    const fakeHome = path.join(tmp, 'home');
    const fakeJava = path.join(tmp, 'jdk');
    const fakeSdk = path.join(tmp, 'sdk');
    const outDir = path.join(tmp, 'out');
    const projDir = makeMockProject(tmp);
    const ksPath = path.join(tmp, 'release.keystore');
    fs.writeFileSync(ksPath, 'ks', 'utf8');

    const mockEnv = {
      PATH: process.env.PATH || '',
      XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
    };
    makeMockTemplates(fakeHome, mockEnv);
    fs.mkdirSync(path.join(fakeJava, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(fakeJava, 'bin', 'java'), '#!/bin/sh\n', 'utf8');
    fs.writeFileSync(path.join(fakeJava, 'bin', 'keytool'), '#!/bin/sh\n', 'utf8');
    fs.mkdirSync(path.join(fakeSdk, 'build-tools', '36.1.0'), { recursive: true });
    fs.writeFileSync(path.join(fakeSdk, 'build-tools', '36.1.0', 'apksigner'), '#!/bin/sh\n', 'utf8');
    fs.mkdirSync(path.join(fakeSdk, 'platforms', 'android-36'), { recursive: true });
    const fakeGodot = path.join(tmp, 'godot');
    fs.writeFileSync(fakeGodot, '#!/bin/sh\n', 'utf8');

    const storePass = 'SuperSecretStore!99';
    const keyPass = 'SuperSecretKey!88';
    const nonAndroidEnvs = [];
    let androidSeenEnv = null;

    const mockExec = (bin, args, opts = {}) => {
      if (bin === fakeGodot && args.includes('--version')) {
        return { status: 0, stdout: '4.8.stable.official.6b1d9928d\n', stderr: '' };
      }
      if (bin === path.join(fakeJava, 'bin', 'java')) {
        return { status: 0, stdout: '', stderr: 'openjdk version "17.0.21" 2026-10-20\n' };
      }
      if (bin === fakeGodot && args.includes('Pilot2D Web')) {
        nonAndroidEnvs.push({ target: 'web', env: opts.env || {} });
        return { status: 1, stdout: '', stderr: 'web failed' };
      }
      if (bin === fakeGodot && args.includes('Pilot2D macOS')) {
        nonAndroidEnvs.push({ target: 'macos', env: opts.env || {} });
        return { status: 1, stdout: '', stderr: 'mac failed' };
      }
      if (bin === fakeGodot && args.includes('Pilot2D Android')) {
        androidSeenEnv = opts.env || {};
        return {
          status: 1,
          stdout: '',
          stderr: `Keystore error: store=${storePass} key=${keyPass} failed`,
        };
      }
      return { status: 1, stdout: '', stderr: 'unexpected' };
    };

    const res = exportGodot4Project({
      projectDir: projDir,
      targets: 'web,macos,android',
      outDir,
      androidKeystore: ksPath,
      androidKeyAlias: 'rel',
      godotBin: fakeGodot,
      javaHome: fakeJava,
      androidSdk: fakeSdk,
      homeDir: fakeHome,
      env: {
        ...mockEnv,
        PILOT2D_ANDROID_KEYSTORE_PASS: storePass,
        PILOT2D_ANDROID_KEY_PASS: keyPass,
      },
      execFileImpl: mockExec,
    });

    assert.equal(res.ok, false);
    assert.equal(nonAndroidEnvs.length, 2);
    for (const item of nonAndroidEnvs) {
      assert.equal(item.env.PILOT2D_ANDROID_KEYSTORE_PASS, undefined, `${item.target} leaked keystore pass`);
      assert.equal(item.env.PILOT2D_ANDROID_KEY_PASS, undefined, `${item.target} leaked key pass`);
      assert.equal(item.env.GODOT_ANDROID_KEYSTORE_RELEASE_PASSWORD, undefined);
      assert.equal(item.env.GODOT_ANDROID_KEYSTORE_DEBUG_PASSWORD, undefined);
    }
    // Preserve caller keystore pass instead of overwriting with distinct keyPass
    assert.equal(androidSeenEnv.GODOT_ANDROID_KEYSTORE_RELEASE_PASSWORD, storePass);

    const rawReport = fs.readFileSync(path.join(outDir, 'export-report.json'), 'utf8');
    assert.equal(rawReport.includes(storePass), false, 'storePass leaked to export-report.json');
    assert.equal(rawReport.includes(keyPass), false, 'keyPass leaked to export-report.json');
    assert.equal(rawReport.includes('[REDACTED]'), true);
    const androidEntry = JSON.parse(rawReport).targets.find((t) => t.target === 'android');
    assert.ok(androidEntry.warnings.some((w) => w.includes('PILOT2D_ANDROID_KEY_PASS differs')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-1: resolveTemplatesDownloadUrl rejects bad redirects, downgrades, non-default ports, and loops before downloading', () => {
  assert.throws(
    () => validateTemplatesUrl('https://github.com:8443/godotengine/godot/releases/download/4.8-stable/t.tpz'),
    { code: 'INVALID_URL' },
  );
  assert.throws(
    () => validateTemplatesUrl('https://github.com@evil.example.com/t.tpz'),
    { code: 'INVALID_URL' },
  );

  const startUrl = 'https://github.com/godotengine/godot/releases/download/4.8-stable/Godot_v4.8-stable_export_templates.tpz';
  const makeRedirectRunner = (location) => {
    let bodyCalls = 0;
    const runner = (_bin, args) => {
      if (args.includes('-o')) bodyCalls += 1;
      return { status: 0, stdout: `HTTP/2 302 \r\nlocation: ${location}\r\n\r\n`, stderr: '' };
    };
    return { runner, getBodyCalls: () => bodyCalls };
  };

  for (const [label, loc, expectedCode] of [
    ['evil-host', 'https://evil.example.com/tpl.tpz', 'DISALLOWED_HOST'],
    ['http-downgrade', 'http://github.com/tpl.tpz', 'INVALID_URL'],
    ['custom-port', 'https://github.com:8443/tpl.tpz', 'INVALID_URL'],
    ['userinfo-at', 'https://github.com@evil.example.com/tpl.tpz', 'INVALID_URL'],
  ]) {
    const mock = makeRedirectRunner(loc);
    assert.throws(
      () => resolveTemplatesDownloadUrl(startUrl, { execFileImpl: mock.runner }),
      { code: expectedCode },
      label,
    );
    assert.equal(mock.getBodyCalls(), 0, `${label} must never download body`);
  }

  // Redirect loop > maxHops rejected
  const loopMock = makeRedirectRunner(startUrl);
  assert.throws(
    () => resolveTemplatesDownloadUrl(startUrl, { execFileImpl: loopMock.runner, maxHops: 3 }),
    { code: 'TOO_MANY_REDIRECTS' },
  );
  assert.equal(loopMock.getBodyCalls(), 0);

  // Valid allowlisted hop with long signed query (> 512 chars) succeeds
  const longQuery = 'sig=' + 'a'.repeat(700);
  const validFinal = `https://release-assets.githubusercontent.com/asset/tpl.tpz?${longQuery}`;
  let hop = 0;
  const okUrl = resolveTemplatesDownloadUrl(startUrl, {
    execFileImpl: (_bin, args) => {
      assert.ok(args.includes('--max-redirs') && args[args.indexOf('--max-redirs') + 1] === '0');
      hop += 1;
      if (hop === 1) {
        return { status: 0, stdout: `HTTP/2 302 \r\nlocation: ${validFinal}\r\n\r\n`, stderr: '' };
      }
      return { status: 0, stdout: 'HTTP/2 200 \r\ncontent-length: 100\r\n\r\n', stderr: '' };
    },
  });
  assert.equal(okUrl, validFinal);
});

test('P1-2: temporary iOS icon uses unique name, preserves pre-existing .pilot2d-export-icon.png, and removes .import/.uid sidecars', () => {
  const tmp = makeTempDir('pilot2d-p12-');
  try {
    const fakeHome = path.join(tmp, 'home');
    const outDir = path.join(tmp, 'out');
    const projDir = makeMockProject(tmp);
    const userIconPath = path.join(projDir, '.pilot2d-export-icon.png');
    fs.writeFileSync(userIconPath, 'USER_ICON_BYTES', 'utf8');

    const mockEnv = {
      PATH: process.env.PATH || '',
      XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
    };
    makeMockTemplates(fakeHome, mockEnv);
    const fakeGodot = path.join(tmp, 'godot');
    fs.writeFileSync(fakeGodot, '#!/bin/sh\n', 'utf8');

    let seenTempIconName = null;
    const mockExec = (bin, args) => {
      if (bin === fakeGodot && args.includes('--version')) {
        return { status: 0, stdout: '4.8.stable.official.6b1d9928d\n', stderr: '' };
      }
      if (bin === fakeGodot && args.includes('Pilot2D iOS')) {
        const pGodot = fs.readFileSync(path.join(projDir, 'project.godot'), 'utf8');
        const m = pGodot.match(/config\/icon="res:\/\/([^"]+)"/);
        assert.ok(m, 'temp icon injected');
        seenTempIconName = m[1];
        assert.notEqual(seenTempIconName, '.pilot2d-export-icon.png');
        // Simulate Godot writing .import and .uid sidecars next to temp icon
        fs.writeFileSync(path.join(projDir, `${seenTempIconName}.import`), '[remap]\n', 'utf8');
        fs.writeFileSync(path.join(projDir, `${seenTempIconName}.uid`), 'uid://temp\n', 'utf8');
        const outProj = args[args.length - 1];
        fs.mkdirSync(outProj, { recursive: true });
        fs.writeFileSync(path.join(outProj, 'project.pbxproj'), '// pbx', 'utf8');
        fs.writeFileSync(path.join(path.dirname(outProj), 'demo-game.pck'), Buffer.from('GDPC1234'));
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected' };
    };

    const res = exportGodot4Project({
      projectDir: projDir,
      targets: 'ios',
      outDir,
      godotBin: fakeGodot,
      noIosSimBuild: true,
      homeDir: fakeHome,
      env: mockEnv,
      execFileImpl: mockExec,
    });

    assert.equal(res.ok, true);
    assert.ok(seenTempIconName);
    // User file untouched byte-for-byte
    assert.equal(fs.readFileSync(userIconPath, 'utf8'), 'USER_ICON_BYTES');
    // Temp icon and sidecars completely removed
    assert.equal(fs.existsSync(path.join(projDir, seenTempIconName)), false);
    assert.equal(fs.existsSync(path.join(projDir, `${seenTempIconName}.import`)), false);
    assert.equal(fs.existsSync(path.join(projDir, `${seenTempIconName}.uid`)), false);
    assert.equal(fs.existsSync(path.join(projDir, 'export_presets.cfg')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-3: verifyWindowsArtifact validates full ZIP central directory and required entries, and inspectZipEntriesSafe blocks zip-bombs', () => {
  const tmp = makeTempDir('pilot2d-p13-');
  try {
    const exePath = path.join(tmp, 'game.exe');
    const pckPath = path.join(tmp, 'game.pck');
    const pe = Buffer.alloc(128);
    pe.write('MZ', 0, 'ascii');
    pe.writeUInt32LE(64, 0x3c);
    pe.write('PE\0\0', 64, 'ascii');
    pe.writeUInt16LE(0x8664, 68);
    fs.writeFileSync(exePath, pe);
    fs.writeFileSync(pckPath, Buffer.from('GDPC1234'));

    // Truncated 4-byte PK header must FAIL
    const truncZip = path.join(tmp, 'trunc.zip');
    fs.writeFileSync(truncZip, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const truncRes = verifyWindowsArtifact({ exePath, pckPath, zipPath: truncZip });
    assert.equal(truncRes.ok, false);
    assert.equal(truncRes.verification.zipValid, false);

    // Valid zip missing .exe must FAIL
    const noExeZip = path.join(tmp, 'no-exe.zip');
    fs.writeFileSync(noExeZip, buildMinimalZip([{ name: 'game.pck', content: 'GDPC1234' }]));
    const noExeRes = verifyWindowsArtifact({ exePath, pckPath, zipPath: noExeZip });
    assert.equal(noExeRes.ok, false);
    assert.ok(noExeRes.errors.some((e) => e.includes('game.exe')));

    // Valid zip missing .pck when embedPck=false must FAIL
    const noPckZip = path.join(tmp, 'no-pck.zip');
    fs.writeFileSync(noPckZip, buildMinimalZip([{ name: 'game.exe', content: 'mz' }]));
    const noPckRes = verifyWindowsArtifact({ exePath, pckPath, zipPath: noPckZip, embedPck: false });
    assert.equal(noPckRes.ok, false);
    assert.ok(noPckRes.errors.some((e) => e.includes('game.pck')));

    // Valid zip with both passes
    const okZip = path.join(tmp, 'ok.zip');
    fs.writeFileSync(
      okZip,
      buildMinimalZip([
        { name: 'game.exe', content: pe },
        { name: 'game.pck', content: 'GDPC1234' },
      ]),
    );
    const okRes = verifyWindowsArtifact({ exePath, pckPath, zipPath: okZip, embedPck: false });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.verification.zipValid, true);
    assert.equal(okRes.verification.zipEntries, 2);

    // Crafted zip-bomb central directory entry claiming 2 GiB uncompressed fails tight cap
    const bombBuf = buildMinimalZip([{ name: 'huge.bin', content: 'tiny' }]);
    const cdOffset = bombBuf.readUInt32LE(bombBuf.length - 6);
    bombBuf.writeUInt32LE(0x7fffffff, cdOffset + 24);
    const bombZip = path.join(tmp, 'bomb.zip');
    fs.writeFileSync(bombZip, bombBuf);
    assert.throws(
      () => inspectZipEntriesSafe(bombZip, { maxUncompressedBytes: 1024 * 1024 }),
      { code: 'UNSAFE_ARCHIVE' },
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('include_filter and exclude_filter defaults, overrides, empty opt-out, CLI forwarding, and injection rejection', () => {
  const defaultCfg = buildExportPresetsCfg({
    targets: ['web', 'macos', 'windows', 'ios', 'android'],
    appName: 'Filter Demo',
    appId: 'com.pilot2d.filterdemo',
    version: '1.0.0',
  });
  assert.equal(DEFAULT_INCLUDE_FILTER, '*.json');
  assert.equal(DEFAULT_EXCLUDE_FILTER, 'pilot2d/*,tests/*,docs/*');
  assert.equal((defaultCfg.match(/include_filter="\*\.json"/g) || []).length, 5);
  assert.equal((defaultCfg.match(/exclude_filter="pilot2d\/\*,tests\/\*,docs\/\*"/g) || []).length, 5);

  const customCfg = buildExportPresetsCfg({
    targets: ['web'],
    includeFilter: '*.json,*.csv',
    excludeFilter: 'addons/pilot2d_runtime/*,tests/*',
  });
  assert.match(customCfg, /include_filter="\*\.json,\*\.csv"/);
  assert.match(customCfg, /exclude_filter="addons\/pilot2d_runtime\/\*,tests\/\*"/);

  const emptyCfg = buildExportPresetsCfg({
    targets: ['web'],
    includeFilter: '',
    excludeFilter: '',
  });
  assert.match(emptyCfg, /include_filter=""/);
  assert.match(emptyCfg, /exclude_filter=""/);

  assert.throws(() => buildExportPresetsCfg({ targets: ['web'], includeFilter: '*.json"\n[evil]' }), {
    code: 'INVALID_PRESET_VALUE',
  });
  assert.throws(() => buildExportPresetsCfg({ targets: ['web'], excludeFilter: 'a\rb' }), {
    code: 'INVALID_PRESET_VALUE',
  });

  const tmp = makeTempDir('pilot2d-filters-cli-');
  try {
    const projDir = makeMockProject(tmp);
    const okDry = runCli([
      'export', '--project', projDir, '--targets', 'web',
      '--include-filter', '', '--exclude-filter', 'tests/*',
      '--dry-run', '--json',
    ]);
    assert.equal(okDry.status, 0, okDry.stderr || okDry.stdout);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P83-A2: pure-Node Mach-O / fat header reader parses universal and single-arch headers without lipo/file', () => {
  const buildFat = (magicBE, entrySize, isBE, cpuTypes) => {
    const buf = Buffer.alloc(8 + cpuTypes.length * entrySize);
    buf.writeUInt32BE(magicBE, 0);
    if (isBE) buf.writeUInt32BE(cpuTypes.length, 4);
    else buf.writeUInt32LE(cpuTypes.length, 4);
    cpuTypes.forEach((cpu, i) => {
      const off = 8 + i * entrySize;
      if (isBE) buf.writeUInt32BE(cpu, off);
      else buf.writeUInt32LE(cpu, off);
    });
    return buf;
  };
  const buildThin = (magicBE, headerSize, isBE, cpuType) => {
    const buf = Buffer.alloc(headerSize);
    buf.writeUInt32BE(magicBE, 0);
    if (isBE) buf.writeUInt32BE(cpuType, 4);
    else buf.writeUInt32LE(cpuType, 4);
    return buf;
  };

  // Universal fat32 BE (0xCAFEBABE): x86_64 + arm64 -> canonical ['arm64', 'x86_64']
  assert.deepEqual(
    parseMachOArchitectures(buildFat(0xcafebabe, 20, true, [0x01000007, 0x0100000c, 0x0100000c])),
    ['arm64', 'x86_64'],
  );
  // Universal fat32 LE (0xBEBAFECA)
  assert.deepEqual(
    parseMachOArchitectures(buildFat(0xbebafeca, 20, false, [0x0100000c, 0x01000007])),
    ['arm64', 'x86_64'],
  );
  // Universal fat64 BE (0xCAFEBABF) & LE (0xBFBAFECA)
  assert.deepEqual(
    parseMachOArchitectures(buildFat(0xcafebabf, 32, true, [0x01000007, 0x0100000c])),
    ['arm64', 'x86_64'],
  );
  assert.deepEqual(
    parseMachOArchitectures(buildFat(0xbfbafeca, 32, false, [0x0100000c, 0x01000007])),
    ['arm64', 'x86_64'],
  );

  // Single-arch 64-bit BE/LE (0xFEEDFACF / 0xCFFAEDFE)
  assert.deepEqual(parseMachOArchitectures(buildThin(0xcffaedfe, 32, false, 0x0100000c)), ['arm64']);
  assert.deepEqual(parseMachOArchitectures(buildThin(0xcffaedfe, 32, false, 0x01000007)), ['x86_64']);
  assert.deepEqual(parseMachOArchitectures(buildThin(0xfeedfacf, 32, true, 0x0100000c)), ['arm64']);

  // Single-arch 32-bit BE/LE (0xFEEDFACE / 0xCEFAEDFE)
  assert.deepEqual(parseMachOArchitectures(buildThin(0xfeedface, 28, true, 0x00000007)), ['i386']);
  assert.deepEqual(parseMachOArchitectures(buildThin(0xcefaedfe, 28, false, 0x0000000c)), ['arm']);

  // Invalid, truncated, Java classfile (nfat_arch > 32), nfat_arch === 0, non-Mach-O
  assert.deepEqual(parseMachOArchitectures(Buffer.alloc(0)), []);
  assert.deepEqual(parseMachOArchitectures(Buffer.from('CF', 'hex')), []);
  assert.deepEqual(parseMachOArchitectures(Buffer.from('not a macho binary at all')), []);
  const javaClass = Buffer.alloc(64);
  javaClass.writeUInt32BE(0xcafebabe, 0);
  javaClass.writeUInt32BE(65, 4); // Java 21 major version > 32
  assert.deepEqual(parseMachOArchitectures(javaClass), []);
  assert.deepEqual(parseMachOArchitectures(buildFat(0xcafebabe, 20, true, [])), []); // nfat_arch === 0
  const truncFat = Buffer.alloc(16);
  truncFat.writeUInt32BE(0xcafebabe, 0);
  truncFat.writeUInt32BE(2, 4);
  assert.deepEqual(parseMachOArchitectures(truncFat), []);
  const truncThin64 = Buffer.alloc(16);
  truncThin64.writeUInt32BE(0xcffaedfe, 0);
  truncThin64.writeUInt32LE(0x0100000c, 4);
  assert.deepEqual(parseMachOArchitectures(truncThin64), []);
  const truncThin32 = Buffer.alloc(16);
  truncThin32.writeUInt32BE(0xcefaedfe, 0);
  truncThin32.writeUInt32LE(0x0000000c, 4);
  assert.deepEqual(parseMachOArchitectures(truncThin32), []);

  // File helper + verifyMacosArtifact succeeding even when lipo/file fail with Xcode stub error
  const tmp = makeTempDir('pilot2d-p83-macho-');
  try {
    const universalBin = buildFat(0xcafebabe, 20, true, [0x0100000c, 0x01000007]);
    const binPath = path.join(tmp, 'Demo');
    fs.writeFileSync(binPath, universalBin);
    assert.deepEqual(inspectMachOArchitectures(binPath), ['arm64', 'x86_64']);
    assert.deepEqual(inspectMachOArchitectures(path.join(tmp, 'missing')), []);
    const symPath = path.join(tmp, 'sym-bin');
    fs.symlinkSync(binPath, symPath);
    assert.deepEqual(inspectMachOArchitectures(symPath), []);

    const realGodotBin = '/Applications/Godot.app/Contents/MacOS/Godot';
    if (process.platform === 'darwin' && fs.existsSync(realGodotBin)) {
      const godotArchs = inspectMachOArchitectures(realGodotBin);
      assert.deepEqual(godotArchs, ['arm64']);
    }

    const zipPath = path.join(tmp, 'demo-macos.zip');
    fs.writeFileSync(zipPath, buildMinimalZip([{ name: 'Demo.app/Contents/MacOS/Demo', content: universalBin }]));

    const badZipPath = path.join(tmp, 'bad-macos.zip');
    fs.writeFileSync(badZipPath, buildMinimalZip([{ name: 'Demo.app/Contents/MacOS/Demo', content: 'not-macho' }]));

    const invoked = [];
    const mockExec = (bin, args) => {
      invoked.push(bin);
      if (bin === 'unzip') {
        const dest = args[args.indexOf('-d') + 1];
        const srcZip = args[args.length - 3];
        fs.mkdirSync(path.join(dest, 'Demo.app', 'Contents', 'MacOS'), { recursive: true });
        const payload = srcZip === zipPath ? universalBin : Buffer.from('not-macho');
        fs.writeFileSync(path.join(dest, 'Demo.app', 'Contents', 'MacOS', 'Demo'), payload);
        return { status: 0, stdout: '', stderr: '' };
      }
      if (bin === 'lipo' || bin === 'file') {
        return { status: 69, stdout: '', stderr: 'You have not agreed to the Xcode license agreements' };
      }
      if (bin === 'codesign') {
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: `unexpected ${bin}` };
    };

    if (process.platform === 'darwin') {
      const okRes = verifyMacosArtifact({ zipPath, execFileImpl: mockExec });
      assert.equal(okRes.ok, true, JSON.stringify(okRes.errors));
      assert.deepEqual(okRes.verification.archs, ['arm64', 'x86_64']);
      assert.equal(invoked.includes('lipo'), false, 'verifyMacosArtifact must not invoke lipo');
      assert.equal(invoked.includes('file'), false, 'verifyMacosArtifact must not invoke file');

      const badRes = verifyMacosArtifact({ zipPath: badZipPath, execFileImpl: mockExec });
      assert.equal(badRes.ok, false);
      assert.deepEqual(badRes.verification.archs, []);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test(
  'LIVE 5-platform headless native export E2E (web, macos, windows, ios, android)',
  { skip: process.env.PILOT2D_TEST_EXPORT !== '1' },
  () => {
    const tmp = makeTempDir('pilot2d-live-export-');
    try {
      const projDir = path.join(tmp, 'pilot2d-export-demo');
      const outDir = path.join(tmp, 'dist');

      const initRes = runCli(['init', projDir, '--template', 'godot4-2d', '--json']);
      assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);

      // Add unimported JSON game data file to verify default include_filter="*.json" packs it into .pck
      fs.mkdirSync(path.join(projDir, 'data'), { recursive: true });
      fs.writeFileSync(path.join(projDir, 'data', 'sample.json'), JSON.stringify({ pilot2dFilterCheck: true }), 'utf8');

      const expRes = runCli([
        'export',
        '--project', projDir,
        '--targets', 'all',
        '--out', outDir,
        '--app-id', 'com.pilot2d.exportdemo',
        '--version', '1.0.0',
        '--json',
      ]);
      assert.equal(expRes.status, 0, expRes.stderr || expRes.stdout);
      const report = JSON.parse(expRes.stdout);
      assert.equal(report.ok, true);
      assert.equal(report.targets.length, 5);
      for (const t of report.targets) {
        assert.equal(t.status, 'passed', `${t.target} failed: ${t.errors.join('; ')}`);
        assert.ok(t.sizeBytes > 0, `${t.target} sizeBytes > 0`);
        assert.match(t.sha256, /^[0-9a-f]{64}$/);
      }

      const web = report.targets.find((t) => t.target === 'web');
      assert.equal(web.verification.wasmMagicOk, true);
      assert.equal(web.verification.pckMagicOk, true);
      assert.equal(web.verification.zipValid, true);

      const mac = report.targets.find((t) => t.target === 'macos');
      assert.equal(mac.verification.hasArm64, true);
      assert.equal(mac.verification.hasX86_64, true);
      assert.equal(mac.verification.codesignOk, true);

      const win = report.targets.find((t) => t.target === 'windows');
      assert.equal(win.verification.mzOk, true);
      assert.equal(win.verification.peOk, true);
      assert.equal(win.verification.pckMagicOk, true);
      assert.equal(win.verification.zipValid, true);
      assert.ok(win.verification.zipEntries >= 2);

      // Confirm default include_filter="*.json" packed unimported data/sample.json into exported .pck
      const winPck = fs.readFileSync(path.join(outDir, 'windows', 'pilot2d-export-demo.pck'));
      assert.equal(winPck.includes(Buffer.from('data/sample.json', 'ascii')), true, 'windows .pck must contain data/sample.json');
      const webPck = fs.readFileSync(path.join(outDir, 'web', 'index.pck'));
      assert.equal(webPck.includes(Buffer.from('data/sample.json', 'ascii')), true, 'web .pck must contain data/sample.json');

      const ios = report.targets.find((t) => t.target === 'ios');
      assert.equal(ios.verification.hasXcodeproj, true);
      assert.equal(ios.verification.simBuildPassed || ios.verification.deviceBuildPassed, true);
      assert.equal(ios.verification.machoVerified, true);

      const android = report.targets.find((t) => t.target === 'android');
      assert.equal(android.verification.hasManifest, true);
      assert.equal(android.verification.hasClassesDex, true);
      assert.equal(android.verification.hasArm64GodotLib, true);
      assert.equal(android.verification.apksignerVerified, true);

      const reportFile = path.join(outDir, 'export-report.json');
      const valRes = runCli(['validate', 'export-report', reportFile, '--json']);
      assert.equal(valRes.status, 0, valRes.stdout);

      const rawReport = fs.readFileSync(reportFile, 'utf8');
      assert.equal(rawReport.includes(FAKE_MAC_PREFIX + '/'), false, 'zero host paths in export-report.json');

      // Zero leftover export_presets.cfg or temporary icon/sidecar files inside user project
      assert.equal(fs.existsSync(path.join(projDir, 'export_presets.cfg')), false);
      const leftoverTemp = fs.readdirSync(projDir).filter((n) => n.startsWith('.pilot2d-export-icon'));
      assert.deepEqual(leftoverTemp, [], 'zero leftover temp icon or .import/.uid sidecars');

      // Zero local macOS GUI Godot spawns
      const guiCheck = spawnSync('pgrep', ['-if', '/Applications/Godot.app'], { encoding: 'utf8' });
      assert.notEqual(guiCheck.status, 0, 'No local macOS GUI Godot process should be running');

      const archiveDir = process.env.PILOT2D_ARCHIVE_EXPORT_DIR;
      if (archiveDir) {
        fs.mkdirSync(archiveDir, { recursive: true });
        fs.copyFileSync(reportFile, path.join(archiveDir, 'export-report.json'));
        const summary = {
          capturedAt: new Date().toISOString(),
          godotVersion: report.godotVersion,
          targets: report.targets.map((t) => ({
            target: t.target,
            status: t.status,
            artifactType: t.artifactType,
            artifactPath: t.artifactPath,
            sizeBytes: t.sizeBytes,
            sha256: t.sha256,
            durationMs: t.durationMs,
            signMode: t.signMode,
            verification: t.verification,
          })),
        };
        fs.writeFileSync(path.join(archiveDir, 'artifact-inventory.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);
