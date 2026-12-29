import {
  createErrorCollector,
  isPlainObject,
  isNonEmptyString,
  isHexColor,
  isFiniteNumber,
  isSafeRelativePath,
  isSafeRelativeModelFilename,
  isSha256Hex,
  checkNoPollution,
  checkUnknownKeys,
  checkNumberRange,
  joinPointer,
} from './validator.mjs';

export const ART_GEN_SPEC_SCHEMA_URI = 'pilot2d://schemas/art-gen-spec/v1';
export const ART_GEN_REPORT_SCHEMA_URI = 'pilot2d://schemas/art-gen-report/v1';

export const ALLOWED_ART_GEN_MODES = Object.freeze([
  'style-txt2img',
  'inpaint-variant',
  'portrait-cutout',
]);
export const ALLOWED_MODEL_PROFILES = Object.freeze([
  'sdxl-ipadapter',
  'sdxl-base',
  'custom',
]);
export const ALLOWED_CONTROL_TYPES = Object.freeze([
  'canny',
  'depth',
  'lineart',
]);
export const ALLOWED_CUTOUT_BACKENDS = Object.freeze([
  'rmbg',
  'birefnet',
  'none',
]);
export const ALLOWED_ART_GEN_BACKENDS = Object.freeze([
  'mock',
  'comfyui-local',
  'comfyui-remote',
]);
export const ALLOWED_INPAINT_STRATEGIES = Object.freeze([
  'latent-noise-mask',
  'vae-encode-inpaint',
]);
export const ALLOWED_ART_GEN_VERDICTS = Object.freeze(['PASS', 'FAIL']);

const MODE_SET = new Set(ALLOWED_ART_GEN_MODES);
const PROFILE_SET = new Set(ALLOWED_MODEL_PROFILES);
const CONTROL_SET = new Set(ALLOWED_CONTROL_TYPES);
const CUTOUT_SET = new Set(ALLOWED_CUTOUT_BACKENDS);
const BACKEND_SET = new Set(ALLOWED_ART_GEN_BACKENDS);
const INPAINT_STRATEGY_SET = new Set(ALLOWED_INPAINT_STRATEGIES);
const VERDICT_SET = new Set(ALLOWED_ART_GEN_VERDICTS);
const MATTE_SET = new Set(['chroma', 'flood', 'ai', 'none']);
const NORMAL_Y_SET = new Set(['opengl', 'directx']);

const ASSET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_SEED = 4294967295;

const SPEC_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'assetId',
  'mode',
  'prompt',
  'negativePrompt',
  'resolution',
  'seed',
  'candidates',
  'steps',
  'cfg',
  'denoise',
  'styleRef',
  'styleWeight',
  'controlGuide',
  'baseImage',
  'maskImage',
  'inpaintStrategy',
  'regionsNorm',
  'featherPx',
  'characterRef',
  'cutoutBackend',
  'modelProfile',
  'checkpoint',
  'ipAdapterModel',
  'clipVisionModel',
  'controlNetModel',
  'postPrep',
]);

const RESOLUTION_KEYS = new Set(['width', 'height']);
const CONTROL_GUIDE_KEYS = new Set(['path', 'type', 'strength']);
const POST_PREP_KEYS = new Set([
  'enabled',
  'matte',
  'keyColor',
  'normalY',
  'godotTres',
  'resRoot',
  'dither',
  'artBible',
]);

const REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'assetId',
  'mode',
  'backend',
  'modelProfile',
  'resolution',
  'seed',
  'candidateCount',
  'selectedCandidateIndex',
  'candidates',
  'maskFile',
  'contactSheetFile',
  'pixelLockCheck',
  'prepResult',
  'verdict',
  'errors',
]);

const CANDIDATE_KEYS = new Set([
  'index',
  'seed',
  'file',
  'width',
  'height',
  'sha256',
  'elapsedMs',
  'promptId',
]);

const PIXEL_LOCK_KEYS = new Set([
  'preservedPixelRatio',
  'maxUnmaskedDelta',
  'passed',
]);

function checkResolution(res, pointer, c) {
  if (!isPlainObject(res)) {
    c.add(pointer, 'Required object with width and height');
    return;
  }
  checkUnknownKeys(res, RESOLUTION_KEYS, pointer, c);
  for (const dim of ['width', 'height']) {
    const dimPtr = joinPointer(pointer, dim);
    const ok = checkNumberRange(res[dim], dimPtr, c, { min: 256, max: 4096, integer: true });
    if (ok && res[dim] % 8 !== 0) {
      c.add(dimPtr, 'Must be a multiple of 8');
    }
  }
}

export function validateRegionsNorm(regions, pointer, c) {
  if (!Array.isArray(regions)) {
    c.add(pointer, 'Expected array of [x, y, w, h] rectangles');
    return;
  }
  if (regions.length < 1 || regions.length > 32) {
    c.add(pointer, 'Must contain between 1 and 32 rectangles');
  }
  regions.forEach((rect, idx) => {
    const rPtr = joinPointer(pointer, idx);
    if (!Array.isArray(rect) || rect.length !== 4) {
      c.add(rPtr, 'Expected [x, y, w, h] tuple of 4 numbers');
      return;
    }
    const [x, y, w, h] = rect;
    const xOk = isFiniteNumber(x);
    const yOk = isFiniteNumber(y);
    const wOk = isFiniteNumber(w);
    const hOk = isFiniteNumber(h);
    if (!xOk) c.add(joinPointer(rPtr, 0), 'Expected finite number');
    if (!yOk) c.add(joinPointer(rPtr, 1), 'Expected finite number');
    if (!wOk) c.add(joinPointer(rPtr, 2), 'Expected finite number');
    if (!hOk) c.add(joinPointer(rPtr, 3), 'Expected finite number');
    if (!xOk || !yOk || !wOk || !hOk) return;

    if (x < 0 || x >= 1) c.add(joinPointer(rPtr, 0), 'Must satisfy 0 <= x < 1');
    if (y < 0 || y >= 1) c.add(joinPointer(rPtr, 1), 'Must satisfy 0 <= y < 1');
    if (w <= 0) c.add(joinPointer(rPtr, 2), 'Must be > 0');
    if (h <= 0) c.add(joinPointer(rPtr, 3), 'Must be > 0');
    if (x + w > 1.0001) c.add(rPtr, 'x + w must be <= 1.0001');
    if (y + h > 1.0001) c.add(rPtr, 'y + h must be <= 1.0001');
  });
}

function checkVersionHeader(data, expectedSchemaUri, c) {
  const hasVersion = data.schemaVersion !== undefined;
  const hasSchema = data.$schema !== undefined;
  if (!hasVersion && !hasSchema) {
    c.add('/schemaVersion', `Required schemaVersion: 1 or $schema: "${expectedSchemaUri}"`);
    return;
  }
  if (hasVersion && data.schemaVersion !== 1) {
    c.add('/schemaVersion', 'Must be 1');
  }
  if (hasSchema && data.$schema !== expectedSchemaUri) {
    c.add('/$schema', `Expected "${expectedSchemaUri}"`);
  }
}

export function validateArtGenSpec(data) {
  const c = createErrorCollector();
  if (!checkNoPollution(data, c)) return c.result();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected object');
    return c.result();
  }

  checkUnknownKeys(data, SPEC_TOP_KEYS, '', c);
  checkVersionHeader(data, ART_GEN_SPEC_SCHEMA_URI, c);

  if (typeof data.assetId !== 'string' || !ASSET_ID_RE.test(data.assetId)) {
    c.add('/assetId', 'Required assetId matching /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/');
  }

  if (!MODE_SET.has(data.mode)) {
    c.add('/mode', `Expected one of: ${ALLOWED_ART_GEN_MODES.join(', ')}`);
  }

  if (typeof data.prompt !== 'string' || data.prompt.trim().length < 1) {
    c.add('/prompt', 'Required non-empty string');
  } else if (data.prompt.length > 4000) {
    c.add('/prompt', 'Must be <= 4000 characters');
  }

  if (data.negativePrompt !== undefined) {
    if (typeof data.negativePrompt !== 'string') {
      c.add('/negativePrompt', 'Expected string');
    } else if (data.negativePrompt.length > 2000) {
      c.add('/negativePrompt', 'Must be <= 2000 characters');
    }
  }

  checkResolution(data.resolution, '/resolution', c);

  if (data.seed !== undefined) {
    checkNumberRange(data.seed, '/seed', c, { min: 0, max: MAX_SEED, integer: true });
  }
  if (data.candidates !== undefined) {
    checkNumberRange(data.candidates, '/candidates', c, { min: 1, max: 4, integer: true });
  }
  if (data.steps !== undefined) {
    checkNumberRange(data.steps, '/steps', c, { min: 1, max: 80, integer: true });
  }
  if (data.cfg !== undefined) {
    checkNumberRange(data.cfg, '/cfg', c, { min: 1, max: 20 });
  }
  if (data.denoise !== undefined) {
    checkNumberRange(data.denoise, '/denoise', c, { min: 0.05, max: 1 });
  }

  if (data.styleRef !== undefined && !isSafeRelativePath(data.styleRef)) {
    c.add('/styleRef', 'Expected safe relative path');
  }
  if (data.styleWeight !== undefined) {
    checkNumberRange(data.styleWeight, '/styleWeight', c, { min: 0, max: 1.5 });
  }

  if (data.controlGuide !== undefined) {
    if (!isPlainObject(data.controlGuide)) {
      c.add('/controlGuide', 'Expected object');
    } else {
      checkUnknownKeys(data.controlGuide, CONTROL_GUIDE_KEYS, '/controlGuide', c);
      if (!isSafeRelativePath(data.controlGuide.path)) {
        c.add('/controlGuide/path', 'Required safe relative path');
      }
      if (!CONTROL_SET.has(data.controlGuide.type)) {
        c.add('/controlGuide/type', `Expected one of: ${ALLOWED_CONTROL_TYPES.join(', ')}`);
      }
      if (data.controlGuide.strength !== undefined) {
        checkNumberRange(data.controlGuide.strength, '/controlGuide/strength', c, { min: 0, max: 2 });
      }
    }
  }

  if (data.baseImage !== undefined && !isSafeRelativePath(data.baseImage)) {
    c.add('/baseImage', 'Expected safe relative path');
  }
  if (data.maskImage !== undefined && !isSafeRelativePath(data.maskImage)) {
    c.add('/maskImage', 'Expected safe relative path');
  }
  if (data.inpaintStrategy !== undefined && !INPAINT_STRATEGY_SET.has(data.inpaintStrategy)) {
    c.add('/inpaintStrategy', `Expected one of: ${ALLOWED_INPAINT_STRATEGIES.join(', ')}`);
  }
  if (data.regionsNorm !== undefined) {
    validateRegionsNorm(data.regionsNorm, '/regionsNorm', c);
  }
  if (data.featherPx !== undefined) {
    checkNumberRange(data.featherPx, '/featherPx', c, { min: 0, max: 128, integer: true });
  }
  if (data.characterRef !== undefined && !isSafeRelativePath(data.characterRef)) {
    c.add('/characterRef', 'Expected safe relative path');
  }
  if (data.cutoutBackend !== undefined && !CUTOUT_SET.has(data.cutoutBackend)) {
    c.add('/cutoutBackend', `Expected one of: ${ALLOWED_CUTOUT_BACKENDS.join(', ')}`);
  }
  if (data.modelProfile !== undefined && !PROFILE_SET.has(data.modelProfile)) {
    c.add('/modelProfile', `Expected one of: ${ALLOWED_MODEL_PROFILES.join(', ')}`);
  }

  for (const field of ['checkpoint', 'ipAdapterModel', 'clipVisionModel', 'controlNetModel']) {
    if (data[field] !== undefined && !isSafeRelativeModelFilename(data[field])) {
      c.add(`/${field}`, 'Expected safe relative model filename without "..", leading "/", "\\", ":", or control chars');
    }
  }

  if (data.postPrep !== undefined) {
    if (!isPlainObject(data.postPrep)) {
      c.add('/postPrep', 'Expected object');
    } else {
      checkUnknownKeys(data.postPrep, POST_PREP_KEYS, '/postPrep', c);
      if (data.postPrep.enabled !== undefined && typeof data.postPrep.enabled !== 'boolean') {
        c.add('/postPrep/enabled', 'Expected boolean');
      }
      if (data.postPrep.matte !== undefined && !MATTE_SET.has(data.postPrep.matte)) {
        c.add('/postPrep/matte', 'Expected one of: chroma, flood, ai, none');
      }
      if (data.postPrep.keyColor !== undefined && !isHexColor(data.postPrep.keyColor)) {
        c.add('/postPrep/keyColor', 'Expected #RRGGBB hex color');
      }
      if (data.postPrep.normalY !== undefined && !NORMAL_Y_SET.has(data.postPrep.normalY)) {
        c.add('/postPrep/normalY', 'Expected "opengl" or "directx"');
      }
      if (data.postPrep.godotTres !== undefined && typeof data.postPrep.godotTres !== 'boolean') {
        c.add('/postPrep/godotTres', 'Expected boolean');
      }
      if (data.postPrep.resRoot !== undefined) {
        if (
          typeof data.postPrep.resRoot !== 'string' ||
          !data.postPrep.resRoot.startsWith('res://') ||
          data.postPrep.resRoot.includes('..') ||
          data.postPrep.resRoot.includes('\0') ||
          data.postPrep.resRoot.includes('\\')
        ) {
          c.add('/postPrep/resRoot', 'Expected safe res:// resource root');
        }
      }
      if (data.postPrep.dither !== undefined && typeof data.postPrep.dither !== 'boolean') {
        c.add('/postPrep/dither', 'Expected boolean');
      }
      if (data.postPrep.artBible !== undefined && !isSafeRelativePath(data.postPrep.artBible)) {
        c.add('/postPrep/artBible', 'Expected safe relative path');
      }
    }
  }

  // Mode-specific XOR & required fields
  if (data.mode === 'inpaint-variant') {
    if (data.baseImage === undefined) {
      c.add('/baseImage', 'Required for mode "inpaint-variant"');
    }
    const hasMask = data.maskImage !== undefined;
    const hasRegions = data.regionsNorm !== undefined;
    if (!hasMask && !hasRegions) {
      c.add('/maskImage', 'Mode "inpaint-variant" requires exactly one of maskImage or regionsNorm');
    } else if (hasMask && hasRegions) {
      c.add('/maskImage', 'Mode "inpaint-variant" must provide either maskImage or regionsNorm, not both');
    }
  }

  return c.result();
}

export function validateArtGenReport(data) {
  const c = createErrorCollector();
  if (!checkNoPollution(data, c)) return c.result();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected object');
    return c.result();
  }

  checkUnknownKeys(data, REPORT_TOP_KEYS, '', c);
  checkVersionHeader(data, ART_GEN_REPORT_SCHEMA_URI, c);

  if (typeof data.assetId !== 'string' || !ASSET_ID_RE.test(data.assetId)) {
    c.add('/assetId', 'Required assetId matching /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/');
  }
  if (!MODE_SET.has(data.mode)) {
    c.add('/mode', `Expected one of: ${ALLOWED_ART_GEN_MODES.join(', ')}`);
  }
  if (!BACKEND_SET.has(data.backend)) {
    c.add('/backend', `Expected one of: ${ALLOWED_ART_GEN_BACKENDS.join(', ')}`);
  }
  if (!PROFILE_SET.has(data.modelProfile)) {
    c.add('/modelProfile', `Expected one of: ${ALLOWED_MODEL_PROFILES.join(', ')}`);
  }

  checkResolution(data.resolution, '/resolution', c);
  checkNumberRange(data.seed, '/seed', c, { min: 0, max: MAX_SEED, integer: true });
  const countOk = checkNumberRange(data.candidateCount, '/candidateCount', c, {
    min: 1,
    max: 4,
    integer: true,
  });
  checkNumberRange(data.selectedCandidateIndex, '/selectedCandidateIndex', c, {
    min: 0,
    max: countOk ? data.candidateCount - 1 : 3,
    integer: true,
  });

  if (!Array.isArray(data.candidates)) {
    c.add('/candidates', 'Required array');
  } else {
    if (data.candidates.length > 4) {
      c.add('/candidates', 'Must contain at most 4 candidates');
    }
    if (data.verdict === 'PASS' && countOk && data.candidates.length !== data.candidateCount) {
      c.add('/candidates', `PASS report must contain exactly ${data.candidateCount} candidate(s)`);
    }
    data.candidates.forEach((cand, idx) => {
      const ptr = joinPointer('/candidates', idx);
      if (!isPlainObject(cand)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(cand, CANDIDATE_KEYS, ptr, c);
      checkNumberRange(cand.index, joinPointer(ptr, 'index'), c, { min: 0, max: 3, integer: true });
      checkNumberRange(cand.seed, joinPointer(ptr, 'seed'), c, { min: 0, max: MAX_SEED, integer: true });
      if (!isSafeRelativePath(cand.file)) {
        c.add(joinPointer(ptr, 'file'), 'Required safe relative path');
      }
      checkNumberRange(cand.width, joinPointer(ptr, 'width'), c, { min: 1, max: 16384, integer: true });
      checkNumberRange(cand.height, joinPointer(ptr, 'height'), c, { min: 1, max: 16384, integer: true });
      if (!isSha256Hex(cand.sha256)) {
        c.add(joinPointer(ptr, 'sha256'), 'Required 64-character hex SHA-256 digest');
      }
      checkNumberRange(cand.elapsedMs, joinPointer(ptr, 'elapsedMs'), c, { min: 0 });
      if (!isNonEmptyString(cand.promptId)) {
        c.add(joinPointer(ptr, 'promptId'), 'Required non-empty string');
      }
    });
  }

  if (data.maskFile !== undefined && !isSafeRelativePath(data.maskFile)) {
    c.add('/maskFile', 'Expected safe relative path');
  }
  if (data.contactSheetFile !== undefined && !isSafeRelativePath(data.contactSheetFile)) {
    c.add('/contactSheetFile', 'Expected safe relative path');
  }

  if (data.pixelLockCheck !== undefined) {
    if (!isPlainObject(data.pixelLockCheck)) {
      c.add('/pixelLockCheck', 'Expected object');
    } else {
      checkUnknownKeys(data.pixelLockCheck, PIXEL_LOCK_KEYS, '/pixelLockCheck', c);
      checkNumberRange(data.pixelLockCheck.preservedPixelRatio, '/pixelLockCheck/preservedPixelRatio', c, {
        min: 0,
        max: 1,
      });
      checkNumberRange(data.pixelLockCheck.maxUnmaskedDelta, '/pixelLockCheck/maxUnmaskedDelta', c, {
        min: 0,
        max: 255,
      });
      if (typeof data.pixelLockCheck.passed !== 'boolean') {
        c.add('/pixelLockCheck/passed', 'Expected boolean');
      }
    }
  }

  if (data.prepResult !== undefined && !isPlainObject(data.prepResult)) {
    c.add('/prepResult', 'Expected object');
  }

  if (!VERDICT_SET.has(data.verdict)) {
    c.add('/verdict', `Expected one of: ${ALLOWED_ART_GEN_VERDICTS.join(', ')}`);
  } else if (data.verdict === 'PASS' && data.pixelLockCheck?.passed === false) {
    c.add('/verdict', 'PASS report cannot have pixelLockCheck.passed === false');
  }

  if (!Array.isArray(data.errors)) {
    c.add('/errors', 'Required array');
  } else {
    data.errors.forEach((entry, idx) => {
      if (typeof entry !== 'string') {
        c.add(joinPointer('/errors', idx), 'Expected string');
      }
    });
  }

  return c.result();
}
