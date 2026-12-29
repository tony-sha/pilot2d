import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertNoNullByte,
  ensureDir,
  Pilot2DError,
  spawnFileCapture,
} from '../security/safe-io.mjs';

export const DEFAULT_TEMPLATES_VERSION = '4.8.stable';
export const DEFAULT_TEMPLATES_URL =
  'https://github.com/godotengine/godot/releases/download/4.8-stable/Godot_v4.8-stable_export_templates.tpz';

export const ALLOWLISTED_TEMPLATES_HOSTS = Object.freeze([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export const REQUIRED_TEMPLATE_FILES = Object.freeze([
  'web_nothreads_release.zip',
  'macos.zip',
  'windows_release_x86_64.exe',
  'ios.zip',
  'android_release.apk',
  'android_debug.apk',
]);

// Linear O(n) strict HTTPS URL validation (no shell metacharacters, no whitespace, no userinfo `@`)
const SAFE_TEMPLATES_URL_RE = /^https:\/\/[A-Za-z0-9._~:/?#[\]!+,=%-]{1,512}$/;
const SAFE_REDIRECT_URL_RE = /^https:\/\/[A-Za-z0-9._~:/?#[\]!+,=%-]{1,2048}$/;
const DEFAULT_MAX_ZIP_ENTRIES = 50_000;
const DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES = 8 * 1024 * 1024 * 1024; // 8 GiB
const DEFAULT_MAX_REDIRECT_HOPS = 5;
const ALLOWED_HOST_SET = new Set(ALLOWLISTED_TEMPLATES_HOSTS);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ZIP_MAGIC_LOCAL = 0x04034b50;
const ZIP_MAGIC_EMPTY = 0x06054b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CDH_SIG = 0x02014b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const UNIX_FILETYPE_MASK = 0o170000;
const UNIX_SYMLINK_MODE = 0o120000;

/**
 * Redact a host home directory prefix with `~` so JSON reports never leak host user paths.
 */
export function redactHomePath(absPath, homeDir = os.homedir()) {
  if (!absPath || typeof absPath !== 'string') return absPath ?? null;
  if (!homeDir) return absPath;
  const normHome = path.resolve(homeDir);
  const normPath = path.resolve(absPath);
  if (normPath === normHome) return '~';
  if (normPath.startsWith(normHome + path.sep)) {
    return '~' + normPath.slice(normHome.length);
  }
  return absPath;
}

/**
 * Extract the Godot export templates folder name (e.g. `4.8.stable`) from `--version` output.
 */
export function parseGodotTemplateVersion(versionStr) {
  if (typeof versionStr !== 'string') return DEFAULT_TEMPLATES_VERSION;
  const first = versionStr.trim().split('\n')[0] || '';
  const m = first.match(/^(\d+\.\d+(?:\.\d+)?\.(?:stable|beta\d*|rc\d*|alpha\d*|dev\d*))/i);
  return m ? m[1] : DEFAULT_TEMPLATES_VERSION;
}

/**
 * Extract Godot major.minor string (e.g. `4.8`) for editor_settings-<major.minor>.tres.
 */
export function parseGodotMinorVersion(versionStr) {
  if (typeof versionStr !== 'string') return '4.8';
  const m = versionStr.trim().match(/^(\d+\.\d+)/);
  return m ? m[1] : '4.8';
}

/**
 * Strictly validate an export templates download URL (HTTPS only, default port, no userinfo, GitHub host allowlist).
 */
export function validateTemplatesUrl(rawUrl, { allowLongQuery = false } = {}) {
  const re = allowLongQuery ? SAFE_REDIRECT_URL_RE : SAFE_TEMPLATES_URL_RE;
  const maxLen = allowLongQuery ? 2048 : 512;
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    throw new Pilot2DError('Invalid templates URL: expected non-empty HTTPS URL', 2, 'INVALID_URL');
  }
  if (!re.test(rawUrl)) {
    throw new Pilot2DError(
      `Invalid templates URL: must be HTTPS without whitespace, userinfo, or shell metacharacters (max ${maxLen} chars)`,
      2,
      'INVALID_URL',
    );
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Pilot2DError('Invalid templates URL: failed URL parsing', 2, 'INVALID_URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Pilot2DError('Invalid templates URL: only HTTPS is allowed', 2, 'INVALID_URL');
  }
  if (parsed.username || parsed.password) {
    throw new Pilot2DError('Invalid templates URL: embedded credentials are not allowed', 2, 'INVALID_URL');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new Pilot2DError(
      `Invalid templates URL: non-default port "${parsed.port}" is not allowed`,
      2,
      'INVALID_URL',
    );
  }
  // Also catch explicit `:443`? Check raw authority so even explicit port syntax fails predictably if non-standard.
  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_HOST_SET.has(hostname)) {
    throw new Pilot2DError(
      `Disallowed templates host "${hostname}". Allowed hosts: ${ALLOWLISTED_TEMPLATES_HOSTS.join(', ')}`,
      2,
      'DISALLOWED_HOST',
    );
  }
  let decodedPath = parsed.pathname;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    throw new Pilot2DError('Invalid templates URL: malformed percent-encoding', 2, 'INVALID_URL');
  }
  if (decodedPath.includes('..') || decodedPath.includes('\\') || CONTROL_CHAR_RE.test(decodedPath)) {
    throw new Pilot2DError('Invalid templates URL: unsafe path sequence', 2, 'INVALID_URL');
  }
  return rawUrl;
}

/**
 * Step-by-step HTTPS redirect resolver that validates EVERY redirect hop against
 * `validateTemplatesUrl` BEFORE following it or downloading any response body.
 */
export function resolveTemplatesDownloadUrl(
  startUrl,
  { execFileImpl = defaultExecCapture, maxHops = DEFAULT_MAX_REDIRECT_HOPS } = {},
) {
  let currentUrl = validateTemplatesUrl(startUrl);
  for (let hop = 0; hop <= maxHops; hop += 1) {
    const headRes = execFileImpl(
      'curl',
      [
        '-sSI',
        '--max-redirs', '0',
        '--proto', '=https',
        '--max-time', '30',
        currentUrl,
      ],
      { timeout: 35_000, maxBuffer: 1024 * 1024 },
    );
    if (!headRes || headRes.error || headRes.status !== 0) {
      throw new Pilot2DError(
        `Failed to resolve templates URL: ${headRes?.error?.message ?? (String(headRes?.stderr || '').trim() || 'HEAD request failed')}`,
        2,
        'DOWNLOAD_FAILED',
      );
    }
    const rawHeaders = String(headRes.stdout || '');
    const blocks = rawHeaders.split(/\r?\n\r?\n/).filter((b) => /^HTTP\//i.test(b.trim()));
    const finalBlock = blocks.length > 0 ? blocks[blocks.length - 1] : rawHeaders;
    const statusMatch = finalBlock.match(/^HTTP\/[^\s]+\s+(\d{3})/im);
    const statusCode = statusMatch ? Number.parseInt(statusMatch[1], 10) : 0;

    if (statusCode >= 300 && statusCode < 400) {
      if (hop >= maxHops) {
        throw new Pilot2DError(
          `Too many redirects while resolving templates URL (max ${maxHops})`,
          2,
          'TOO_MANY_REDIRECTS',
        );
      }
      const locMatch = finalBlock.match(/^location:\s*([^\r\n]+)/im);
      if (!locMatch) {
        throw new Pilot2DError(
          `Redirect response (${statusCode}) missing Location header`,
          2,
          'DOWNLOAD_FAILED',
        );
      }
      let nextUrl;
      try {
        nextUrl = new URL(locMatch[1].trim(), currentUrl).toString();
      } catch {
        throw new Pilot2DError('Invalid redirect Location URL', 2, 'INVALID_URL');
      }
      // Reject non-HTTPS, non-allowlisted host, userinfo, non-default port BEFORE requesting next hop
      currentUrl = validateTemplatesUrl(nextUrl, { allowLongQuery: true });
      continue;
    }

    if (statusCode >= 200 && statusCode < 300) {
      return currentUrl;
    }

    throw new Pilot2DError(
      `Unexpected HTTP status ${statusCode || 'unknown'} while resolving templates URL`,
      2,
      'DOWNLOAD_FAILED',
    );
  }
  throw new Pilot2DError(
    `Too many redirects while resolving templates URL (max ${maxHops})`,
    2,
    'TOO_MANY_REDIRECTS',
  );
}

/**
 * Resolve the standard OS-specific Godot export templates base directory.
 */
export function resolveGodotDataDir({ homeDir = os.homedir(), platform = process.platform, env = process.env } = {}) {
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Godot');
  }
  if (platform === 'win32') {
    return path.join(env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'Godot');
  }
  return path.join(env.XDG_DATA_HOME || path.join(homeDir, '.local', 'share'), 'godot');
}

/**
 * Resolve the versioned Godot export templates directory (e.g. `.../export_templates/4.8.stable`).
 */
export function resolveExportTemplatesDir({
  godotVersion = DEFAULT_TEMPLATES_VERSION,
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  const versionFolder = parseGodotTemplateVersion(godotVersion);
  return path.join(resolveGodotDataDir({ homeDir, platform, env }), 'export_templates', versionFolder);
}

/**
 * Resolve the cached pilot2d Android debug keystore path.
 */
export function resolveDebugKeystorePath({ homeDir = os.homedir() } = {}) {
  return path.join(homeDir, '.cache', 'pilot2d', 'android-debug.keystore');
}

function defaultExecCapture(binary, args, options = {}) {
  return spawnFileCapture(binary, args, {
    timeout: options.timeout ?? 10_000,
    ...(options.env ? { env: options.env } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.maxBuffer ? { maxBuffer: options.maxBuffer } : {}),
  });
}

function probeBin(binary, args = ['--version'], execFileImpl = defaultExecCapture) {
  const res = execFileImpl(binary, args, { timeout: 5000 });
  if (!res || res.error) return { found: false, version: null, status: null, stdout: '', stderr: '' };
  const stdout = String(res.stdout || '');
  const stderr = String(res.stderr || '');
  const text = `${stdout}\n${stderr}`.trim();
  const firstLine = text.split('\n').find((l) => l.trim().length > 0) ?? null;
  return { found: res.status === 0, version: firstLine, status: res.status, stdout, stderr };
}

function parseSemverTuple(name) {
  const m = String(name).match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return null;
  return [
    Number.parseInt(m[1], 10),
    Number.parseInt(m[2] ?? '0', 10),
    Number.parseInt(m[3] ?? '0', 10),
  ];
}

function compareSemverDesc(a, b) {
  const ta = parseSemverTuple(a) ?? [0, 0, 0];
  const tb = parseSemverTuple(b) ?? [0, 0, 0];
  for (let i = 0; i < 3; i += 1) {
    if (ta[i] !== tb[i]) return tb[i] - ta[i];
  }
  return String(b).localeCompare(String(a));
}

function parseJavaMajorVersion(text) {
  const m = String(text || '').match(/version\s+"(\d+)(?:\.(\d+))?/i);
  if (!m) return null;
  const first = Number.parseInt(m[1], 10);
  if (first === 1 && m[2]) {
    return Number.parseInt(m[2], 10);
  }
  return first;
}

function findGodotBinaryInternal(explicitGodotBin, execFileImpl) {
  const candidates = explicitGodotBin
    ? [explicitGodotBin]
    : ['/Applications/Godot.app/Contents/MacOS/Godot', '/opt/homebrew/bin/godot', 'godot'];
  for (const cand of candidates) {
    if (!cand) continue;
    assertNoNullByte(cand, 'godot binary');
    if (cand.startsWith('/') && !fs.existsSync(cand)) continue;
    const probe = probeBin(cand, ['--version'], execFileImpl);
    if (probe.found) {
      return { path: cand, version: probe.version };
    }
  }
  return { path: null, version: null };
}

function findJavaHomeInternal({ javaHome, execFileImpl, env = process.env, platform = process.platform }) {
  const candidates = [];
  if (javaHome) candidates.push(javaHome);
  if (env.JAVA_HOME) candidates.push(env.JAVA_HOME);
  if (platform === 'darwin') {
    candidates.push(
      '/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home',
      '/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
      '/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home',
      '/usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home',
      '/usr/local/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
    );
  }
  for (const v of ['17', '21', '17+', null]) {
    if (platform === 'darwin') {
      const args = v ? ['-v', v] : [];
      const res = execFileImpl('/usr/libexec/java_home', args, { timeout: 5000 });
      if (res && res.status === 0 && res.stdout) {
        const line = String(res.stdout).trim().split('\n')[0];
        if (line) candidates.push(line);
      }
    }
  }

  const seen = new Set();
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    const javaExe = path.join(cand, 'bin', platform === 'win32' ? 'java.exe' : 'java');
    const keytoolExe = path.join(cand, 'bin', platform === 'win32' ? 'keytool.exe' : 'keytool');
    if (!fs.existsSync(javaExe)) continue;
    const probe = probeBin(javaExe, ['-version'], execFileImpl);
    if (!probe.found) continue;
    const combined = `${probe.stdout}\n${probe.stderr}`;
    const major = parseJavaMajorVersion(combined);
    if (major !== null && major >= 17) {
      return {
        found: true,
        ready: fs.existsSync(keytoolExe),
        home: cand,
        javaBin: javaExe,
        keytoolBin: fs.existsSync(keytoolExe) ? keytoolExe : null,
        version: probe.version,
        majorVersion: major,
      };
    }
  }
  return {
    found: false,
    ready: false,
    home: null,
    javaBin: null,
    keytoolBin: null,
    version: null,
    majorVersion: null,
  };
}

function findAndroidSdkInternal({ androidSdk, homeDir = os.homedir(), env = process.env, platform = process.platform }) {
  const candidates = [];
  if (androidSdk) candidates.push(androidSdk);
  if (env.ANDROID_HOME) candidates.push(env.ANDROID_HOME);
  if (env.ANDROID_SDK_ROOT) candidates.push(env.ANDROID_SDK_ROOT);
  candidates.push(
    path.join(homeDir, 'Library', 'Android', 'sdk'),
    path.join(homeDir, 'Android', 'Sdk'),
  );

  const seen = new Set();
  for (const sdkRoot of candidates) {
    if (!sdkRoot || seen.has(sdkRoot)) continue;
    seen.add(sdkRoot);
    if (!fs.existsSync(sdkRoot)) continue;

    const buildToolsDir = path.join(sdkRoot, 'build-tools');
    let buildToolsVersion = null;
    let buildToolsVersions = [];
    let apksignerBin = null;
    let zipalignBin = null;
    if (fs.existsSync(buildToolsDir)) {
      const entries = fs.readdirSync(buildToolsDir).filter((n) => parseSemverTuple(n) !== null);
      entries.sort(compareSemverDesc);
      buildToolsVersions = entries;
      for (const ver of entries) {
        const signerName = platform === 'win32' ? 'apksigner.bat' : 'apksigner';
        const alignName = platform === 'win32' ? 'zipalign.exe' : 'zipalign';
        const candSigner = path.join(buildToolsDir, ver, signerName);
        if (fs.existsSync(candSigner)) {
          buildToolsVersion = ver;
          apksignerBin = candSigner;
          const candAlign = path.join(buildToolsDir, ver, alignName);
          zipalignBin = fs.existsSync(candAlign) ? candAlign : null;
          break;
        }
      }
    }

    const adbName = platform === 'win32' ? 'adb.exe' : 'adb';
    const adbCandidate = path.join(sdkRoot, 'platform-tools', adbName);
    const adbBin = fs.existsSync(adbCandidate) ? adbCandidate : null;

    const platformsDir = path.join(sdkRoot, 'platforms');
    const platforms = fs.existsSync(platformsDir)
      ? fs.readdirSync(platformsDir).filter((n) => /^android-\d+/.test(n)).sort().reverse()
      : [];

    const ndkDir = path.join(sdkRoot, 'ndk');
    const ndks = fs.existsSync(ndkDir)
      ? fs.readdirSync(ndkDir).filter((n) => parseSemverTuple(n) !== null).sort(compareSemverDesc)
      : [];

    return {
      found: true,
      ready: Boolean(apksignerBin && platforms.length > 0),
      sdkRoot,
      buildToolsVersion,
      buildToolsVersions,
      apksignerBin,
      zipalignBin,
      adbBin,
      platforms,
      ndks,
    };
  }

  return {
    found: false,
    ready: false,
    sdkRoot: null,
    buildToolsVersion: null,
    buildToolsVersions: [],
    apksignerBin: null,
    zipalignBin: null,
    adbBin: null,
    platforms: [],
    ndks: [],
  };
}

function findXcodeInternal({ execFileImpl, platform = process.platform }) {
  if (platform !== 'darwin') {
    return {
      found: false,
      ready: false,
      version: null,
      iosSdkVersion: null,
      iosSimulatorSdkVersion: null,
      codesignReady: false,
      lipoReady: false,
    };
  }
  const xcodebuild = probeBin('xcodebuild', ['-version'], execFileImpl);
  const iosSdk = probeBin('xcrun', ['--sdk', 'iphoneos', '--show-sdk-version'], execFileImpl);
  const iosSimSdk = probeBin('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-version'], execFileImpl);
  const codesign = probeBin('which', ['codesign'], execFileImpl);
  const lipo = probeBin('which', ['lipo'], execFileImpl);
  return {
    found: xcodebuild.found,
    ready: Boolean(xcodebuild.found && iosSdk.found && iosSimSdk.found),
    version: xcodebuild.version,
    iosSdkVersion: iosSdk.found ? iosSdk.version : null,
    iosSimulatorSdkVersion: iosSimSdk.found ? iosSimSdk.version : null,
    codesignReady: codesign.found,
    lipoReady: lipo.found,
  };
}

/**
 * Internal toolchain probe returning real absolute paths for execution modules.
 * NEVER emit this object directly to CLI JSON output — use `probeExportToolchain()`.
 */
export function resolveExportToolchainInternal({
  godotBin = null,
  javaHome = null,
  androidSdk = null,
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  execFileImpl = defaultExecCapture,
} = {}) {
  const godot = findGodotBinaryInternal(godotBin, execFileImpl);
  const templatesVersion = parseGodotTemplateVersion(godot.version);
  const templatesDir = resolveExportTemplatesDir({
    godotVersion: godot.version || DEFAULT_TEMPLATES_VERSION,
    homeDir,
    platform,
    env,
  });

  const installedTemplates = fs.existsSync(templatesDir)
    ? fs.readdirSync(templatesDir).sort()
    : [];
  const installedSet = new Set(installedTemplates);
  const missingTemplates = REQUIRED_TEMPLATE_FILES.filter((f) => !installedSet.has(f));
  const templatesReady = Boolean(godot.path && fs.existsSync(templatesDir) && missingTemplates.length === 0);

  const xcode = findXcodeInternal({ execFileImpl, platform });
  const java = findJavaHomeInternal({ javaHome, execFileImpl, env, platform });
  const android = findAndroidSdkInternal({ androidSdk, homeDir, env, platform });
  const debugKeystorePath = resolveDebugKeystorePath({ homeDir });
  const debugKeystoreExists = fs.existsSync(debugKeystorePath);

  return {
    godot: {
      found: Boolean(godot.path),
      path: godot.path,
      version: godot.version,
      minorVersion: parseGodotMinorVersion(godot.version),
    },
    templatesVersion,
    templatesDir,
    templatesReady,
    installedCount: installedTemplates.length,
    missingTemplates,
    xcode,
    java,
    android,
    debugKeystore: {
      path: debugKeystorePath,
      exists: debugKeystoreExists,
    },
  };
}

function getRequiredAndroidSdkForGodot(minorVersion) {
  if (minorVersion === '4.8') {
    return { buildTools: '36.1.0', platform: 'android-36' };
  }
  return null;
}

/**
 * Public read-only export toolchain probe with all host home paths redacted to `~`.
 * Safe for `pilot2d templates status --json` and `pilot2d doctor --json`.
 */
export function probeExportToolchain(options = {}) {
  const homeDir = options.homeDir ?? os.homedir();
  const raw = resolveExportToolchainInternal(options);
  const reqAndroid = getRequiredAndroidSdkForGodot(raw.godot.minorVersion);
  const missingAndroidPackages = [];
  if (reqAndroid) {
    if (!raw.android.buildToolsVersions.includes(reqAndroid.buildTools)) {
      missingAndroidPackages.push(`build-tools;${reqAndroid.buildTools}`);
    }
    if (!raw.android.platforms.includes(reqAndroid.platform)) {
      missingAndroidPackages.push(`platforms;${reqAndroid.platform}`);
    }
  }
  const androidHint = missingAndroidPackages.length > 0
    ? `sdkmanager ${missingAndroidPackages.map((p) => `"${p}"`).join(' ')}`
    : null;
  return {
    godotFound: raw.godot.found,
    godotVersion: raw.godot.version,
    templatesVersion: raw.templatesVersion,
    templatesDir: redactHomePath(raw.templatesDir, homeDir),
    templatesReady: raw.templatesReady,
    installedTemplateCount: raw.installedCount,
    missingTemplates: raw.missingTemplates,
    xcode: {
      found: raw.xcode.found,
      ready: raw.xcode.ready,
      version: raw.xcode.version,
      iosSdkVersion: raw.xcode.iosSdkVersion,
      iosSimulatorSdkVersion: raw.xcode.iosSimulatorSdkVersion,
      codesignReady: raw.xcode.codesignReady,
      lipoReady: raw.xcode.lipoReady,
    },
    java: {
      found: raw.java.found,
      ready: raw.java.ready,
      home: redactHomePath(raw.java.home, homeDir),
      version: raw.java.version,
      majorVersion: raw.java.majorVersion,
    },
    android: {
      found: raw.android.found,
      ready: raw.android.ready,
      sdkRoot: redactHomePath(raw.android.sdkRoot, homeDir),
      buildToolsVersion: raw.android.buildToolsVersion,
      buildToolsVersions: raw.android.buildToolsVersions,
      apksignerReady: Boolean(raw.android.apksignerBin),
      adbReady: Boolean(raw.android.adbBin),
      platforms: raw.android.platforms,
      ndks: raw.android.ndks,
      ...(reqAndroid ? { requiredBuildTools: reqAndroid.buildTools, requiredPlatform: reqAndroid.platform } : {}),
      ...(missingAndroidPackages.length > 0 ? { missingPackages: missingAndroidPackages, installHint: androidHint } : {}),
    },
    debugKeystore: {
      location: redactHomePath(raw.debugKeystore.path, homeDir),
      exists: raw.debugKeystore.exists,
    },
    targetsReady: {
      web: raw.templatesReady,
      macos: raw.templatesReady && (process.platform !== 'darwin' || (raw.xcode.codesignReady && raw.xcode.lipoReady)),
      windows: raw.templatesReady,
      ios: raw.templatesReady && raw.xcode.ready,
      android: raw.templatesReady && raw.java.ready && raw.android.ready,
    },
  };
}

/**
 * Pure-Node ZIP central directory inspector (supports standard ZIP32 and ZIP64 EOCD).
 * Validates entry paths, Unix mode bits, entry count, and total uncompressed bytes without reading payloads into RAM.
 * Rejects traversal (`..`), absolute paths, backslashes, drive letters, NUL bytes, symlinks, and zip-bombs.
 */
export function inspectZipEntriesSafe(
  zipPath,
  {
    maxEntries = DEFAULT_MAX_ZIP_ENTRIES,
    maxUncompressedBytes = DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES,
  } = {},
) {
  assertNoNullByte(zipPath, 'zip archive path');
  const fd = fs.openSync(zipPath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 22) {
      throw new Pilot2DError('Archive is empty or too small to be a valid ZIP file', 2, 'INVALID_ARCHIVE');
    }

    const head = Buffer.alloc(4);
    fs.readSync(fd, head, 0, 4, 0);
    const sig0 = head.readUInt32LE(0);
    if (sig0 !== ZIP_MAGIC_LOCAL && sig0 !== ZIP_MAGIC_EMPTY) {
      throw new Pilot2DError('Invalid archive header: expected ZIP magic (PK\\x03\\x04)', 2, 'INVALID_ARCHIVE');
    }

    // Locate EOCD record inside trailing 65,557 bytes
    const tailLen = Math.min(stat.size, 65_557);
    const tailStart = stat.size - tailLen;
    const tailBuf = Buffer.alloc(tailLen);
    fs.readSync(fd, tailBuf, 0, tailLen, tailStart);

    let eocdOffsetInTail = -1;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tailBuf.readUInt32LE(i) === ZIP_EOCD_SIG) {
        const commentLen = tailBuf.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tailLen) {
          eocdOffsetInTail = i;
          break;
        }
      }
    }
    if (eocdOffsetInTail < 0) {
      throw new Pilot2DError('Invalid ZIP archive: End of Central Directory record not found', 2, 'INVALID_ARCHIVE');
    }

    let totalEntries = tailBuf.readUInt16LE(eocdOffsetInTail + 10);
    let cdSize = tailBuf.readUInt32LE(eocdOffsetInTail + 12);
    let cdOffset = tailBuf.readUInt32LE(eocdOffsetInTail + 16);

    // Handle ZIP64 locator if present
    if ((totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) && eocdOffsetInTail >= 20) {
      const locOff = eocdOffsetInTail - 20;
      if (tailBuf.readUInt32LE(locOff) === ZIP64_LOCATOR_SIG) {
        const zip64EocdOffset = Number(tailBuf.readBigUInt64LE(locOff + 8));
        if (zip64EocdOffset < 0 || zip64EocdOffset + 56 > stat.size) {
          throw new Pilot2DError('Invalid ZIP64 archive offset', 2, 'INVALID_ARCHIVE');
        }
        const z64 = Buffer.alloc(56);
        fs.readSync(fd, z64, 0, 56, zip64EocdOffset);
        if (z64.readUInt32LE(0) !== ZIP64_EOCD_SIG) {
          throw new Pilot2DError('Invalid ZIP64 EOCD signature', 2, 'INVALID_ARCHIVE');
        }
        totalEntries = Number(z64.readBigUInt64LE(32));
        cdSize = Number(z64.readBigUInt64LE(40));
        cdOffset = Number(z64.readBigUInt64LE(48));
      }
    }

    if (totalEntries > maxEntries) {
      throw new Pilot2DError(`Archive contains too many entries (${totalEntries} > ${maxEntries})`, 2, 'UNSAFE_ARCHIVE');
    }
    if (cdSize > 64 * 1024 * 1024 || cdOffset < 0 || cdOffset + cdSize > stat.size) {
      throw new Pilot2DError('Invalid ZIP central directory bounds', 2, 'INVALID_ARCHIVE');
    }

    const cdBuf = Buffer.alloc(cdSize);
    fs.readSync(fd, cdBuf, 0, cdSize, cdOffset);

    const entries = [];
    let totalUncompressedBytes = 0;
    let pos = 0;
    for (let i = 0; i < totalEntries; i += 1) {
      if (pos + 46 > cdBuf.length || cdBuf.readUInt32LE(pos) !== ZIP_CDH_SIG) {
        throw new Pilot2DError('Corrupt ZIP central directory entry', 2, 'INVALID_ARCHIVE');
      }
      const versionMadeBy = cdBuf.readUInt16LE(pos + 4);
      let compressedSize = cdBuf.readUInt32LE(pos + 20);
      let uncompressedSize = cdBuf.readUInt32LE(pos + 24);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const extAttr = cdBuf.readUInt32LE(pos + 38);
      const nameStart = pos + 46;
      const nameEnd = nameStart + nameLen;
      const extraEnd = nameEnd + extraLen;
      if (extraEnd + commentLen > cdBuf.length) {
        throw new Pilot2DError('Truncated ZIP central directory entry', 2, 'INVALID_ARCHIVE');
      }
      if (uncompressedSize === 0xffffffff && extraLen >= 4) {
        let ep = nameEnd;
        while (ep + 4 <= extraEnd) {
          const headerId = cdBuf.readUInt16LE(ep);
          const dataSize = cdBuf.readUInt16LE(ep + 2);
          if (headerId === 0x0001 && dataSize >= 8 && ep + 4 + 8 <= extraEnd) {
            uncompressedSize = Number(cdBuf.readBigUInt64LE(ep + 4));
            if (compressedSize === 0xffffffff && dataSize >= 16 && ep + 4 + 16 <= extraEnd) {
              compressedSize = Number(cdBuf.readBigUInt64LE(ep + 12));
            }
            break;
          }
          ep += 4 + dataSize;
        }
      }
      totalUncompressedBytes += uncompressedSize;
      if (!Number.isFinite(totalUncompressedBytes) || totalUncompressedBytes > maxUncompressedBytes) {
        throw new Pilot2DError(
          `Archive uncompressed size exceeds limit (${maxUncompressedBytes} bytes)`,
          2,
          'UNSAFE_ARCHIVE',
        );
      }
      const name = cdBuf.subarray(nameStart, nameEnd).toString('utf8');
      pos = extraEnd + commentLen;

      // Reject zip-slip & unsafe filenames
      if (
        name.length === 0 ||
        name.includes('\0') ||
        name.includes('\\') ||
        name.startsWith('/') ||
        /^[A-Za-z]:/.test(name) ||
        CONTROL_CHAR_RE.test(name) ||
        name.split('/').some((seg) => seg === '..')
      ) {
        throw new Pilot2DError(`Unsafe archive entry path rejected: "${name}"`, 2, 'UNSAFE_ARCHIVE');
      }

      // Reject Unix symlinks (creator OS 3 = Unix)
      const creatorOs = (versionMadeBy >>> 8) & 0xff;
      const unixMode = (extAttr >>> 16) & 0xffff;
      if (creatorOs === 3 && (unixMode & UNIX_FILETYPE_MASK) === UNIX_SYMLINK_MODE) {
        throw new Pilot2DError(`Unsafe archive symlink entry rejected: "${name}"`, 2, 'UNSAFE_ARCHIVE');
      }
      // Also catch symlink mode bits even if creator OS differs
      if (unixMode !== 0 && (unixMode & UNIX_FILETYPE_MASK) === UNIX_SYMLINK_MODE) {
        throw new Pilot2DError(`Unsafe archive symlink entry rejected: "${name}"`, 2, 'UNSAFE_ARCHIVE');
      }

      entries.push({ name, unixMode });
    }
    return entries;
  } finally {
    fs.closeSync(fd);
  }
}

function assertNoSymlinksRecursive(rootDir) {
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Pilot2DError(`Extracted archive contained forbidden symlink: "${entry}"`, 2, 'UNSAFE_ARCHIVE');
      }
      if (stat.isDirectory()) {
        stack.push(full);
      }
    }
  }
}

/**
 * Safely download, validate (zip-slip + symlink safe), and atomically install official Godot export templates.
 */
export function installExportTemplates({
  godotBin = null,
  templatesUrl = DEFAULT_TEMPLATES_URL,
  templatesDir = null,
  dryRun = false,
  force = false,
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  execFileImpl = defaultExecCapture,
} = {}) {
  const validatedUrl = validateTemplatesUrl(templatesUrl);
  const raw = resolveExportToolchainInternal({
    godotBin,
    homeDir,
    platform,
    env,
    execFileImpl,
  });

  const targetDir = templatesDir ? path.resolve(templatesDir) : raw.templatesDir;
  assertNoNullByte(targetDir, 'templates directory');
  const redactedDir = redactHomePath(targetDir, homeDir);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      executed: false,
      templatesVersion: raw.templatesVersion,
      templatesUrl: validatedUrl,
      templatesDir: redactedDir,
      alreadyReady: raw.templatesReady && !templatesDir,
      commands: [
        `resolve-redirects-strict --max-hops ${DEFAULT_MAX_REDIRECT_HOPS} ${validatedUrl}`,
        'curl -fS --max-redirs 0 --proto =https -o <tmp>.tpz <finalValidatedUrl>',
        'verify-zip-central-directory --reject-traversal --reject-symlinks <tmp>.tpz',
        `unzip -q -o <tmp>.tpz -d <staging> && atomic-install <staging>/templates -> ${redactedDir}`,
      ],
    };
  }

  if (!raw.godot.found && !templatesDir) {
    throw new Pilot2DError(
      'Godot binary not found. Install Godot 4.8 or pass --godot-bin <path>.',
      2,
      'GODOT_MISSING',
    );
  }

  // Refuse symlink target directory
  if (fs.existsSync(targetDir)) {
    const tStat = fs.lstatSync(targetDir);
    if (tStat.isSymbolicLink()) {
      throw new Pilot2DError('Refusing to install templates into a symlink directory', 2, 'SYMLINK_ESCAPE');
    }
    if (!force && !templatesDir && raw.templatesReady) {
      return {
        ok: true,
        dryRun: false,
        executed: false,
        alreadyInstalled: true,
        templatesVersion: raw.templatesVersion,
        templatesDir: redactedDir,
        installedTemplateCount: raw.installedCount,
      };
    }
  }

  const parentDir = path.dirname(targetDir);
  ensureDir(parentDir);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot2d-templates-'));
  const tmpTpz = path.join(tmpRoot, 'export_templates.tpz');
  const stagingDir = path.join(tmpRoot, 'staging');
  const swapOldDir = `${targetDir}.pilot2d-bak-${process.pid}`;
  let movedOld = false;

  try {
    // Resolve every redirect hop manually and validate each Location against allowlist BEFORE downloading body
    const finalUrl = resolveTemplatesDownloadUrl(validatedUrl, { execFileImpl });
    const dlRes = execFileImpl(
      'curl',
      [
        '-fS',
        '--retry', '2',
        '--max-redirs', '0',
        '--proto', '=https',
        '--max-time', '2400',
        '-o', tmpTpz,
        finalUrl,
      ],
      { timeout: 2_420_000, maxBuffer: 4 * 1024 * 1024 },
    );
    if (!dlRes || dlRes.error || dlRes.status !== 0) {
      throw new Pilot2DError(
        `Failed to download export templates: ${dlRes?.error?.message ?? (String(dlRes?.stderr || '').trim() || 'curl failed')}`,
        2,
        'DOWNLOAD_FAILED',
      );
    }

    // Validate ZIP magic & central directory BEFORE extracting a single byte
    const entries = inspectZipEntriesSafe(tmpTpz);
    if (entries.length === 0) {
      throw new Pilot2DError('Downloaded export templates archive is empty', 2, 'INVALID_ARCHIVE');
    }

    ensureDir(stagingDir);
    const unzipRes = execFileImpl('unzip', ['-q', '-o', tmpTpz, '-d', stagingDir], {
      timeout: 300_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (!unzipRes || unzipRes.error || unzipRes.status !== 0) {
      throw new Pilot2DError(
        `Failed to unpack export templates archive: ${unzipRes?.error?.message ?? String(unzipRes?.stderr || '').trim()}`,
        2,
        'UNPACK_FAILED',
      );
    }

    const extractedTemplatesDir = path.join(stagingDir, 'templates');
    if (!fs.existsSync(extractedTemplatesDir) || !fs.statSync(extractedTemplatesDir).isDirectory()) {
      throw new Pilot2DError(
        'Export templates archive missing expected top-level "templates/" directory',
        2,
        'INVALID_ARCHIVE',
      );
    }
    assertNoSymlinksRecursive(extractedTemplatesDir);

    // Atomic install via rename (copy fallback if cross-device EXDEV)
    if (fs.existsSync(targetDir)) {
      fs.renameSync(targetDir, swapOldDir);
      movedOld = true;
    }
    try {
      fs.renameSync(extractedTemplatesDir, targetDir);
    } catch (renameErr) {
      if (renameErr && renameErr.code === 'EXDEV') {
        ensureDir(targetDir);
        try {
          fs.cpSync(extractedTemplatesDir, targetDir, { recursive: true, verbatimSymlinks: true });
        } catch (cpErr) {
          fs.rmSync(targetDir, { recursive: true, force: true });
          throw cpErr;
        }
      } else {
        throw renameErr;
      }
    }
    if (movedOld && fs.existsSync(swapOldDir)) {
      fs.rmSync(swapOldDir, { recursive: true, force: true });
      movedOld = false;
    }

    const installed = fs.readdirSync(targetDir).sort();
    const installedSet = new Set(installed);
    const missing = REQUIRED_TEMPLATE_FILES.filter((f) => !installedSet.has(f));

    return {
      ok: missing.length === 0,
      dryRun: false,
      executed: true,
      alreadyInstalled: false,
      templatesVersion: raw.templatesVersion,
      templatesDir: redactedDir,
      installedTemplateCount: installed.length,
      missingTemplates: missing,
    };
  } catch (err) {
    if (movedOld && fs.existsSync(swapOldDir) && !fs.existsSync(targetDir)) {
      fs.renameSync(swapOldDir, targetDir);
    }
    throw err;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}
