import fs from 'node:fs';
import path from 'node:path';
import {
  assertNoNullByte,
  ensureDir,
  Pilot2DError,
  resolveContainedPath,
  writeFileContained,
} from '../security/safe-io.mjs';
import {
  SHADER_AUDIT_REPORT_SCHEMA_URI,
  validateShaderAuditReport,
} from '../schema/shader-audit.mjs';

export const SHADER_MAX_FILES = 500;
export const SHADER_MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_MAX_SCREEN_TEXTURE_PASSES = 1;
export const DEFAULT_MAX_TEXTURE_TAPS = 16;

const SKIP_DIRS = new Set(['.git', '.godot', 'node_modules', '.verify-out']);
const MAX_TAP_ESTIMATE = 1_000_000;
const MAX_LOOP_MULTIPLIER = 100_000;

const DESKTOP_ONLY_TOKENS = new Set([
  'hint_depth_texture',
  'hint_normal_roughness_texture',
  'DEPTH_TEXTURE',
  'NORMAL_ROUGHNESS_TEXTURE',
  'image2D',
  'uimage2D',
  'iimage2D',
  'sampler2DMS',
  'dFdxFine',
  'dFdyFine',
]);

const SAMPLER_TYPES = new Set([
  'sampler2D',
  'isampler2D',
  'usampler2D',
  'sampler2DArray',
  'isampler2DArray',
  'usampler2DArray',
  'samplerCube',
  'samplerCubeArray',
  'sampler3D',
  'isampler3D',
  'usampler3D',
  'sampler2DMS',
  'samplerExternalOES',
]);

const DECL_TYPE_TOKENS = new Set([
  'float',
  'int',
  'uint',
  'bool',
  'vec2',
  'vec3',
  'vec4',
  'ivec2',
  'ivec3',
  'ivec4',
  'uvec2',
  'uvec3',
  'uvec4',
  'bvec2',
  'bvec3',
  'bvec4',
  'mat2',
  'mat3',
  'mat4',
  'void',
  ...SAMPLER_TYPES,
]);

const INT_TYPE_TOKENS = new Set(['int', 'uint', 'ivec2', 'ivec3', 'ivec4', 'uvec2', 'uvec3', 'uvec4']);
const FLOAT_TYPE_TOKENS = new Set(['float', 'vec2', 'vec3', 'vec4', 'mat2', 'mat3', 'mat4']);
const FLOAT_BUILTIN_NAMES = new Set([
  'UV',
  'SCREEN_UV',
  'TEXTURE_PIXEL_SIZE',
  'SCREEN_PIXEL_SIZE',
  'TIME',
  'COLOR',
  'FRAGCOORD',
  'VERTEX',
  'POINT_COORD',
  'NODE_POSITION_WORLD',
  'MODEL_MATRIX',
  'PI',
  'TAU',
  'E',
]);
const FLOAT_CHECK_FUNCTIONS = new Set(['mix', 'clamp', 'smoothstep', 'pow', 'step']);
const TEXTURE_CALL_FUNCTIONS = new Set(['texture', 'textureLod', 'texelFetch']);
const QUALIFIER_TOKENS = new Set([
  'const',
  'uniform',
  'varying',
  'in',
  'out',
  'inout',
  'highp',
  'mediump',
  'lowp',
  'flat',
  'smooth',
  'global',
  'instance',
]);
const CONTROL_KEYWORDS = new Set(['if', 'else', 'for', 'while', 'do', 'switch', 'case', 'return', 'discard', 'break', 'continue']);

function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function isDigit(ch) {
  return ch >= '0' && ch <= '9';
}

function isHexDigit(ch) {
  return isDigit(ch) || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
}

/**
 * Pure-Node comment- and string-aware lexer for Godot `.gdshader` files.
 * Preserves exact 1-based line and column numbers without catastrophic regexes.
 */
export function tokenizeGdShader(source) {
  const tokens = [];
  const text = String(source ?? '');
  const len = text.length;
  let i = 0;
  let line = 1;
  let col = 1;

  const advance = () => {
    const ch = text[i];
    i += 1;
    if (ch === '\n') {
      line += 1;
      col = 1;
    } else {
      col += 1;
    }
    return ch;
  };

  while (i < len) {
    const ch = text[i];
    const next = i + 1 < len ? text[i + 1] : '';

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      advance();
      continue;
    }

    // Line comment //
    if (ch === '/' && next === '/') {
      advance();
      advance();
      while (i < len && text[i] !== '\n') {
        advance();
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      advance();
      advance();
      while (i < len) {
        if (text[i] === '*' && i + 1 < len && text[i + 1] === '/') {
          advance();
          advance();
          break;
        }
        advance();
      }
      continue;
    }

    // Preprocessor directive lines (#include, #define, etc.)
    if (ch === '#') {
      const startLine = line;
      const startCol = col;
      let raw = '';
      while (i < len && text[i] !== '\n') {
        raw += advance();
      }
      tokens.push({ kind: 'directive', value: raw, line: startLine, col: startCol });
      continue;
    }

    // String literals "..." or '...'
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const startLine = line;
      const startCol = col;
      let raw = advance();
      while (i < len) {
        const c = advance();
        raw += c;
        if (c === '\\' && i < len) {
          raw += advance();
        } else if (c === quote) {
          break;
        }
      }
      tokens.push({ kind: 'string', value: raw, line: startLine, col: startCol });
      continue;
    }

    // Identifiers and keywords
    if (isIdentStart(ch)) {
      const startLine = line;
      const startCol = col;
      let val = '';
      while (i < len && isIdentPart(text[i])) {
        val += advance();
      }
      tokens.push({ kind: 'ident', value: val, line: startLine, col: startCol });
      continue;
    }

    // Numbers (hex, float, int)
    if (isDigit(ch) || (ch === '.' && isDigit(next))) {
      const startLine = line;
      const startCol = col;
      let val = '';
      let isFloat = false;
      let isHex = false;
      let isUnsigned = false;

      if (ch === '0' && (next === 'x' || next === 'X')) {
        isHex = true;
        val += advance();
        val += advance();
        while (i < len && isHexDigit(text[i])) {
          val += advance();
        }
        if (i < len && (text[i] === 'u' || text[i] === 'U')) {
          isUnsigned = true;
          val += advance();
        }
      } else {
        while (i < len && isDigit(text[i])) {
          val += advance();
        }
        if (i < len && text[i] === '.') {
          isFloat = true;
          val += advance();
          while (i < len && isDigit(text[i])) {
            val += advance();
          }
        }
        if (i < len && (text[i] === 'e' || text[i] === 'E')) {
          isFloat = true;
          val += advance();
          if (i < len && (text[i] === '+' || text[i] === '-')) {
            val += advance();
          }
          while (i < len && isDigit(text[i])) {
            val += advance();
          }
        }
        if (i < len && (text[i] === 'f' || text[i] === 'F')) {
          isFloat = true;
          val += advance();
        } else if (!isFloat && i < len && (text[i] === 'u' || text[i] === 'U')) {
          isUnsigned = true;
          val += advance();
        }
      }

      tokens.push({
        kind: isFloat ? 'float' : 'int',
        value: val,
        isHex,
        isUnsigned,
        line: startLine,
        col: startCol,
      });
      continue;
    }

    // Two-character operators
    const two = ch + next;
    if (
      two === '==' || two === '!=' || two === '<=' || two === '>=' ||
      two === '++' || two === '--' || two === '&&' || two === '||' ||
      two === '+=' || two === '-=' || two === '*=' || two === '/=' ||
      two === '<<' || two === '>>'
    ) {
      const startLine = line;
      const startCol = col;
      advance();
      advance();
      tokens.push({ kind: 'punct', value: two, line: startLine, col: startCol });
      continue;
    }

    // Single-character punctuation
    const startLine = line;
    const startCol = col;
    advance();
    tokens.push({ kind: 'punct', value: ch, line: startLine, col: startCol });
  }

  return tokens;
}

function findMatchingDelim(tokens, openIdx, openChar, closeChar) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.kind === 'punct') {
      if (t.value === openChar) depth += 1;
      else if (t.value === closeChar) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

function parseIntTokenValue(tok) {
  if (!tok || tok.kind !== 'int') return null;
  const raw = tok.value.replace(/[uU]$/, '');
  const n = tok.isHex ? Number.parseInt(raw, 16) : Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) ? n : null;
}

function evalConstIntExpr(tokens, start, end, constInts, maxDepth = 32) {
  if (start > end) return null;
  // Simple constant integer evaluator supporting literals, const ints, unary +/-, binary +, -, *, / and parens
  let pos = start;
  let depth = 0;

  const parseExpr = () => {
    let val = parseTerm();
    if (val === null) return null;
    while (pos <= end && tokens[pos].kind === 'punct' && (tokens[pos].value === '+' || tokens[pos].value === '-')) {
      const op = tokens[pos].value;
      pos += 1;
      const rhs = parseTerm();
      if (rhs === null) return null;
      val = op === '+' ? val + rhs : val - rhs;
      if (!Number.isSafeInteger(val)) return null;
    }
    return val;
  };

  const parseTerm = () => {
    let val = parseUnary();
    if (val === null) return null;
    while (pos <= end && tokens[pos].kind === 'punct' && (tokens[pos].value === '*' || tokens[pos].value === '/')) {
      const op = tokens[pos].value;
      pos += 1;
      const rhs = parseUnary();
      if (rhs === null) return null;
      if (op === '/') {
        if (rhs === 0) return null;
        val = Math.trunc(val / rhs);
      } else {
        val *= rhs;
      }
      if (!Number.isSafeInteger(val)) return null;
    }
    return val;
  };

  const parseUnary = () => {
    depth += 1;
    if (depth > maxDepth) {
      depth -= 1;
      return null;
    }
    try {
      if (pos > end) return null;
      const tok = tokens[pos];
      if (tok.kind === 'punct' && (tok.value === '+' || tok.value === '-')) {
        pos += 1;
        const inner = parseUnary();
        if (inner === null) return null;
        return tok.value === '-' ? -inner : inner;
      }
      if (tok.kind === 'punct' && tok.value === '(') {
        pos += 1;
        const inner = parseExpr();
        if (inner === null || pos > end || tokens[pos].kind !== 'punct' || tokens[pos].value !== ')') {
          return null;
        }
        pos += 1;
        return inner;
      }
      if (tok.kind === 'int') {
        pos += 1;
        return parseIntTokenValue(tok);
      }
      if (tok.kind === 'ident' && constInts.has(tok.value)) {
        pos += 1;
        return constInts.get(tok.value);
      }
      return null;
    } finally {
      depth -= 1;
    }
  };

  const result = parseExpr();
  if (result === null || pos <= end) return null;
  return result;
}

function isBareSignedIntSlice(tokens, start, end) {
  let s = start;
  while (s <= end && tokens[s].kind === 'punct' && (tokens[s].value === '+' || tokens[s].value === '-')) {
    s += 1;
  }
  if (s !== end) return false;
  const tok = tokens[s];
  return tok.kind === 'int' && !tok.isUnsigned && !tok.isHex;
}

function splitTopLevelArgs(tokens, openParenIdx, closeParenIdx) {
  const args = [];
  let start = openParenIdx + 1;
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  for (let i = openParenIdx + 1; i < closeParenIdx; i += 1) {
    const t = tokens[i];
    if (t.kind === 'punct') {
      if (t.value === '(') depthParen += 1;
      else if (t.value === ')') depthParen = Math.max(0, depthParen - 1);
      else if (t.value === '[') depthBracket += 1;
      else if (t.value === ']') depthBracket = Math.max(0, depthBracket - 1);
      else if (t.value === '{') depthBrace += 1;
      else if (t.value === '}') depthBrace = Math.max(0, depthBrace - 1);
      else if (t.value === ',' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
        if (start <= i - 1) {
          args.push([start, i - 1]);
        } else {
          args.push([start, start - 1]);
        }
        start = i + 1;
      }
    }
  }
  if (openParenIdx + 1 <= closeParenIdx - 1) {
    args.push([start, closeParenIdx - 1]);
  }
  return args;
}

function inferForLoopIterations(tokens, openParenIdx, closeParenIdx, constInts) {
  // Parse semicolon-separated init; cond; step
  const parts = [];
  let segStart = openParenIdx + 1;
  let depth = 0;
  for (let i = openParenIdx + 1; i < closeParenIdx; i += 1) {
    const t = tokens[i];
    if (t.kind === 'punct') {
      if (t.value === '(') depth += 1;
      else if (t.value === ')') depth = Math.max(0, depth - 1);
      else if (t.value === ';' && depth === 0) {
        parts.push([segStart, i - 1]);
        segStart = i + 1;
      }
    }
  }
  parts.push([segStart, closeParenIdx - 1]);
  if (parts.length !== 3) return null;

  const [initS, initE] = parts[0];
  const [condS, condE] = parts[1];
  const [stepS, stepE] = parts[2];

  // Match init: [int|uint] <var> = <constExpr>
  let idx = initS;
  if (idx <= initE && tokens[idx].kind === 'ident' && (tokens[idx].value === 'int' || tokens[idx].value === 'uint')) {
    idx += 1;
  }
  if (idx + 2 > initE) return null;
  if (tokens[idx].kind !== 'ident') return null;
  const loopVar = tokens[idx].value;
  if (tokens[idx + 1].kind !== 'punct' || tokens[idx + 1].value !== '=') return null;
  const startVal = evalConstIntExpr(tokens, idx + 2, initE, constInts);
  if (startVal === null) return null;

  // Match cond: <loopVar> (< | <= | > | >=) <constExpr>
  if (condS + 2 > condE) return null;
  if (tokens[condS].kind !== 'ident' || tokens[condS].value !== loopVar) return null;
  const cmpOp = tokens[condS + 1].kind === 'punct' ? tokens[condS + 1].value : '';
  if (cmpOp !== '<' && cmpOp !== '<=' && cmpOp !== '>' && cmpOp !== '>=') return null;
  const endVal = evalConstIntExpr(tokens, condS + 2, condE, constInts);
  if (endVal === null) return null;

  // Match step: ++i, i++, --i, i--, i += K, i -= K
  let stepDelta = null;
  const stepLen = stepE - stepS + 1;
  if (stepLen === 2) {
    const a = tokens[stepS];
    const b = tokens[stepS + 1];
    if (a.kind === 'ident' && a.value === loopVar && b.kind === 'punct' && (b.value === '++' || b.value === '--')) {
      stepDelta = b.value === '++' ? 1 : -1;
    } else if (b.kind === 'ident' && b.value === loopVar && a.kind === 'punct' && (a.value === '++' || a.value === '--')) {
      stepDelta = a.value === '++' ? 1 : -1;
    }
  } else if (stepLen >= 3 && tokens[stepS].kind === 'ident' && tokens[stepS].value === loopVar && tokens[stepS + 1].kind === 'punct') {
    const op = tokens[stepS + 1].value;
    if (op === '+=' || op === '-=') {
      const mag = evalConstIntExpr(tokens, stepS + 2, stepE, constInts);
      if (mag !== null && mag > 0) {
        stepDelta = op === '+=' ? mag : -mag;
      }
    }
  }
  if (stepDelta === null || stepDelta === 0) return null;

  let count = 0;
  if (stepDelta > 0 && (cmpOp === '<' || cmpOp === '<=')) {
    const span = cmpOp === '<' ? endVal - startVal : endVal - startVal + 1;
    if (span <= 0) return 0;
    count = Math.ceil(span / stepDelta);
  } else if (stepDelta < 0 && (cmpOp === '>' || cmpOp === '>=')) {
    const span = cmpOp === '>' ? startVal - endVal : startVal - endVal + 1;
    if (span <= 0) return 0;
    count = Math.ceil(span / Math.abs(stepDelta));
  } else {
    return null;
  }

  return Math.max(0, Math.min(MAX_LOOP_MULTIPLIER, count));
}

function isTypeDeclPrefix(tokens, idx) {
  let k = idx - 1;
  while (k >= 0 && tokens[k].kind === 'ident' && QUALIFIER_TOKENS.has(tokens[k].value)) {
    k -= 1;
  }
  if (k < 0) return false;
  if (tokens[k].kind === 'ident' && DECL_TYPE_TOKENS.has(tokens[k].value)) return true;
  // Also handle e.g. `uniform float weights[4]` where token immediately before identifier is `float`
  return false;
}

function sliceContainsFloatSignal(tokens, start, end, floatVars, intVars) {
  let hasFloat = false;
  let hasInt = false;
  for (let i = start; i <= end; i += 1) {
    const t = tokens[i];
    if (t.kind === 'float') {
      hasFloat = true;
    } else if (t.kind === 'ident') {
      if (FLOAT_TYPE_TOKENS.has(t.value) || FLOAT_BUILTIN_NAMES.has(t.value) || floatVars.has(t.value)) {
        hasFloat = true;
      } else if (INT_TYPE_TOKENS.has(t.value) || intVars.has(t.value)) {
        hasInt = true;
      }
    }
  }
  return { hasFloat, hasInt };
}

/**
 * Audit a single `.gdshader` source string for WebGL2 / GLES300 ES compatibility.
 */
export function auditShaderSource(source, {
  file = 'shader.gdshader',
  maxTextureTaps = DEFAULT_MAX_TEXTURE_TAPS,
} = {}) {
  const tokens = tokenizeGdShader(source);
  const findings = [];

  const constInts = new Map();
  const samplerArrays = new Set();
  const screenSamplers = new Set();
  const floatVars = new Set();
  const intVars = new Set();
  let usesScreenTexture = false;
  let estimatedTextureTaps = 0;

  // Pass 1: gather declarations (const int, sampler arrays, screen texture samplers, typed vars)
  let depth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.kind === 'punct') {
      if (t.value === '{') depth += 1;
      else if (t.value === '}') depth = Math.max(0, depth - 1);
      continue;
    }
    if (t.kind !== 'ident') continue;

    // Track `hint_screen_texture` / `SCREEN_TEXTURE`
    if (t.value === 'hint_screen_texture' || t.value === 'SCREEN_TEXTURE') {
      usesScreenTexture = true;
      if (t.value === 'hint_screen_texture') {
        // Walk backwards on current statement for `uniform sampler2D <name> : hint_screen_texture`
        for (let k = i - 1; k >= Math.max(0, i - 6); k -= 1) {
          if (tokens[k].kind === 'punct' && tokens[k].value === ';') break;
          if (tokens[k].kind === 'ident' && SAMPLER_TYPES.has(tokens[k].value) && k + 1 < tokens.length && tokens[k + 1].kind === 'ident') {
            screenSamplers.add(tokens[k + 1].value);
            break;
          }
        }
      }
    }

    // Track `const int <name> = <expr>;`
    if (t.value === 'const' && i + 4 < tokens.length) {
      if (
        tokens[i + 1].kind === 'ident' &&
        (tokens[i + 1].value === 'int' || tokens[i + 1].value === 'uint') &&
        tokens[i + 2].kind === 'ident' &&
        tokens[i + 3].kind === 'punct' &&
        tokens[i + 3].value === '='
      ) {
        const name = tokens[i + 2].value;
        intVars.add(name);
        let semi = i + 4;
        while (semi < tokens.length && !(tokens[semi].kind === 'punct' && tokens[semi].value === ';')) {
          semi += 1;
        }
        const val = evalConstIntExpr(tokens, i + 4, semi - 1, constInts);
        if (val !== null) {
          constInts.set(name, val);
        }
      }
    }

    // Track sampler array declarations
    if (SAMPLER_TYPES.has(t.value) && i + 2 < tokens.length && tokens[i + 1].kind === 'ident') {
      const name = tokens[i + 1].value;
      if (tokens[i + 2].kind === 'punct' && tokens[i + 2].value === '[') {
        samplerArrays.add(name);
      }
    }

    // Track variable types for implicit int->float checks
    if (FLOAT_TYPE_TOKENS.has(t.value) && i + 1 < tokens.length && tokens[i + 1].kind === 'ident') {
      const nextName = tokens[i + 1].value;
      // Ignore function declarations (`float foo(`)
      const after = i + 2 < tokens.length ? tokens[i + 2] : null;
      if (!(after && after.kind === 'punct' && after.value === '(')) {
        floatVars.add(nextName);
      }
    }
    if (INT_TYPE_TOKENS.has(t.value) && i + 1 < tokens.length && tokens[i + 1].kind === 'ident') {
      const nextName = tokens[i + 1].value;
      const after = i + 2 < tokens.length ? tokens[i + 2] : null;
      if (!(after && after.kind === 'punct' && after.value === '(')) {
        intVars.add(nextName);
      }
    }
  }

  // Pass 2: rule checks with brace/loop stack tracking
  let braceDepth = 0;
  let currentFnName = null;
  let pendingFnName = null;
  let pendingLoopInfo = null; // { multiplier: number, isDynamic: boolean }
  const blockStack = []; // entries: { isLoop: boolean, multiplier: number, isDynamic: boolean, isFn: boolean }
  let inForHeader = false;
  let forHeaderEnd = -1;
  let warnedScreenInLoop = false;
  let warnedDynamicLoopTap = false;

  const getLoopState = () => {
    let multiplier = 1;
    let inLoop = false;
    let inDynamicLoop = false;
    for (const b of blockStack) {
      if (b.isLoop) {
        inLoop = true;
        if (b.isDynamic) inDynamicLoop = true;
        multiplier = Math.min(MAX_LOOP_MULTIPLIER, multiplier * b.multiplier);
      }
    }
    return { multiplier, inLoop, inDynamicLoop };
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];

    if (inForHeader && i > forHeaderEnd) {
      inForHeader = false;
      if (pendingLoopInfo !== null && !(t.kind === 'punct' && t.value === '{') && !(t.kind === 'punct' && t.value === ';')) {
        blockStack.push({
          isLoop: true,
          multiplier: pendingLoopInfo.multiplier,
          isDynamic: pendingLoopInfo.isDynamic,
          isFn: false,
          unbraced: true,
        });
        pendingLoopInfo = null;
      }
    }

    // Rule 3: Desktop-only built-ins / hints
    if (t.kind === 'ident' && DESKTOP_ONLY_TOKENS.has(t.value)) {
      findings.push({
        code: 'SHADER_DESKTOP_ONLY_BUILTIN',
        severity: 'error',
        file,
        line: t.line,
        col: t.col,
        message: `Desktop/Forward+-only token "${t.value}" is unsupported in WebGL2 Compatibility renderer`,
      });
    }
    if (
      t.kind === 'ident' &&
      t.value === 'shader_type' &&
      i + 1 < tokens.length &&
      tokens[i + 1].kind === 'ident' &&
      tokens[i + 1].value === 'compute'
    ) {
      findings.push({
        code: 'SHADER_DESKTOP_ONLY_BUILTIN',
        severity: 'error',
        file,
        line: t.line,
        col: t.col,
        message: '"shader_type compute" is unsupported in WebGL2 Compatibility renderer',
      });
    }

    // Track function headers at top level (braceDepth === 0)
    if (braceDepth === 0 && t.kind === 'ident' && !CONTROL_KEYWORDS.has(t.value)) {
      if (i + 1 < tokens.length && tokens[i + 1].kind === 'punct' && tokens[i + 1].value === '(') {
        const closeP = findMatchingDelim(tokens, i + 1, '(', ')');
        if (closeP !== -1 && closeP + 1 < tokens.length && tokens[closeP + 1].kind === 'punct' && tokens[closeP + 1].value === '{') {
          pendingFnName = t.value;
        }
      }
    }

    // Track loops (`for`, `while`, `do`)
    if (braceDepth > 0 && t.kind === 'ident' && t.value === 'for') {
      if (i + 1 < tokens.length && tokens[i + 1].kind === 'punct' && tokens[i + 1].value === '(') {
        const closeP = findMatchingDelim(tokens, i + 1, '(', ')');
        if (closeP !== -1) {
          inForHeader = true;
          forHeaderEnd = closeP;
          const iters = inferForLoopIterations(tokens, i + 1, closeP, constInts);
          if (iters !== null) {
            pendingLoopInfo = { multiplier: Math.max(0, iters), isDynamic: false };
          } else {
            pendingLoopInfo = { multiplier: 1, isDynamic: true };
          }
        }
      }
    } else if (braceDepth > 0 && t.kind === 'ident' && t.value === 'while') {
      if (i + 1 < tokens.length && tokens[i + 1].kind === 'punct' && tokens[i + 1].value === '(') {
        const closeP = findMatchingDelim(tokens, i + 1, '(', ')');
        if (closeP !== -1) {
          inForHeader = true;
          forHeaderEnd = closeP;
        }
      }
      pendingLoopInfo = { multiplier: 1, isDynamic: true };
    } else if (braceDepth > 0 && t.kind === 'ident' && t.value === 'do') {
      pendingLoopInfo = { multiplier: 1, isDynamic: true };
    }

    // Block braces
    if (t.kind === 'punct' && t.value === '{') {
      const isFn = braceDepth === 0 && pendingFnName !== null;
      if (isFn) {
        currentFnName = pendingFnName;
        pendingFnName = null;
      }
      const isLoop = pendingLoopInfo !== null;
      blockStack.push({
        isLoop,
        multiplier: isLoop ? pendingLoopInfo.multiplier : 1,
        isDynamic: isLoop ? pendingLoopInfo.isDynamic : false,
        isFn,
      });
      pendingLoopInfo = null;
      braceDepth += 1;
      continue;
    }
    if (t.kind === 'punct' && t.value === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      const popped = blockStack.pop();
      if (popped?.isFn) {
        currentFnName = null;
      }
      continue;
    }

    // Pop unbraced single-statement loops at their terminating semicolon
    if (t.kind === 'punct' && t.value === ';' && !inForHeader) {
      if (pendingLoopInfo !== null) {
        pendingLoopInfo = null;
      }
      while (blockStack.length > 0 && blockStack[blockStack.length - 1].unbraced) {
        blockStack.pop();
      }
    }

    // Rule 1: Non-constant array indexing
    if (t.kind === 'ident' && i + 1 < tokens.length && tokens[i + 1].kind === 'punct' && tokens[i + 1].value === '[') {
      const isDecl = isTypeDeclPrefix(tokens, i);
      const closeB = findMatchingDelim(tokens, i + 1, '[', ']');
      if (!isDecl && closeB !== -1) {
        // Ignore constructor syntax like `float[4](...)` or `float[](...)`
        if (!DECL_TYPE_TOKENS.has(t.value) && !CONTROL_KEYWORDS.has(t.value)) {
          const innerStart = i + 2;
          const innerEnd = closeB - 1;
          if (innerStart <= innerEnd) {
            const constVal = evalConstIntExpr(tokens, innerStart, innerEnd, constInts);
            if (constVal === null) {
              const exprText = tokens.slice(innerStart, innerEnd + 1).map((x) => x.value).join('');
              const isSampler = samplerArrays.has(t.value);
              findings.push({
                code: 'SHADER_NON_CONST_ARRAY_INDEX',
                severity: 'error',
                file,
                line: t.line,
                col: t.col,
                message: isSampler
                  ? `Dynamic indexing on sampler array "${t.value}[${exprText}]" is forbidden in WebGL2 / GLES300 ES`
                  : `Non-constant array index "${t.value}[${exprText}]" is not allowed in WebGL2 / GLES300 ES (use literal or const int)`,
              });
            }
          }
        }
      }
    }

    // Rule 2: Implicit int -> float inside function bodies
    if (braceDepth > 0 && currentFnName !== null && !inForHeader) {
      // Case 2a: `float x = <bare_int>;` or `float x = -<bare_int>;`
      if (t.kind === 'ident' && t.value === 'float' && i + 4 < tokens.length) {
        const varTok = tokens[i + 1];
        const eqTok = tokens[i + 2];
        if (varTok.kind === 'ident' && eqTok.kind === 'punct' && eqTok.value === '=') {
          let semi = i + 3;
          while (semi < tokens.length && !(tokens[semi].kind === 'punct' && (tokens[semi].value === ';' || tokens[semi].value === ','))) {
            semi += 1;
          }
          if (semi > i + 3 && isBareSignedIntSlice(tokens, i + 3, semi - 1)) {
            const lit = tokens.slice(i + 3, semi).map((x) => x.value).join('');
            findings.push({
              code: 'SHADER_IMPLICIT_INT_FLOAT',
              severity: 'error',
              file,
              line: tokens[i + 3].line,
              col: tokens[i + 3].col,
              message: `Implicit int-to-float conversion in "float ${varTok.value} = ${lit}" (use "${lit}.0")`,
            });
          }
        }
      }

      // Case 2b: mix/clamp/smoothstep/pow/step with bare int literals alongside float expressions
      if (
        t.kind === 'ident' &&
        FLOAT_CHECK_FUNCTIONS.has(t.value) &&
        i + 1 < tokens.length &&
        tokens[i + 1].kind === 'punct' &&
        tokens[i + 1].value === '('
      ) {
        const closeP = findMatchingDelim(tokens, i + 1, '(', ')');
        if (closeP !== -1) {
          const args = splitTopLevelArgs(tokens, i + 1, closeP);
          if (args.length >= 2) {
            let anyFloat = false;
            let allNonLitInt = true;
            const bareIntArgs = [];
            for (let aIdx = 0; aIdx < args.length; aIdx += 1) {
              const [aS, aE] = args[aIdx];
              if (aS > aE) continue;
              if (isBareSignedIntSlice(tokens, aS, aE)) {
                bareIntArgs.push({ aIdx, tok: tokens[aS], text: tokens.slice(aS, aE + 1).map((x) => x.value).join('') });
              } else {
                const sig = sliceContainsFloatSignal(tokens, aS, aE, floatVars, intVars);
                if (sig.hasFloat) anyFloat = true;
                if (!sig.hasInt || sig.hasFloat) allNonLitInt = false;
              }
            }
            const shouldFlag = bareIntArgs.length > 0 && (anyFloat || t.value === 'pow' || t.value === 'smoothstep' || t.value === 'step' || (t.value === 'mix' && !allNonLitInt) || !allNonLitInt);
            if (shouldFlag) {
              for (const bad of bareIntArgs) {
                findings.push({
                  code: 'SHADER_IMPLICIT_INT_FLOAT',
                  severity: 'error',
                  file,
                  line: bad.tok.line,
                  col: bad.tok.col,
                  message: `Implicit int-to-float literal "${bad.text}" in ${t.value}() call (use "${bad.text}.0")`,
                });
              }
            }
          }
        }
      }
    }

    // Rule 5: Static texture tap estimation + screen texture in loop warning
    if (
      braceDepth > 0 &&
      t.kind === 'ident' &&
      TEXTURE_CALL_FUNCTIONS.has(t.value) &&
      i + 1 < tokens.length &&
      tokens[i + 1].kind === 'punct' &&
      tokens[i + 1].value === '('
    ) {
      const closeP = findMatchingDelim(tokens, i + 1, '(', ')');
      const loopState = getLoopState();
      estimatedTextureTaps = Math.min(MAX_TAP_ESTIMATE, estimatedTextureTaps + loopState.multiplier);

      if (loopState.inLoop && closeP !== -1) {
        const args = splitTopLevelArgs(tokens, i + 1, closeP);
        if (args.length > 0) {
          const [firstS, firstE] = args[0];
          const firstIdent = firstS <= firstE && tokens[firstS].kind === 'ident' ? tokens[firstS].value : '';
          if ((firstIdent === 'SCREEN_TEXTURE' || screenSamplers.has(firstIdent)) && !warnedScreenInLoop) {
            warnedScreenInLoop = true;
            findings.push({
              code: 'SHADER_SCREEN_TEXTURE_IN_LOOP',
              severity: 'warning',
              file,
              line: t.line,
              col: t.col,
              message: `Screen texture sampler "${firstIdent}" is sampled inside a loop; consider reducing passes for WebGL2 performance`,
            });
          }
        }
        if (loopState.inDynamicLoop && !warnedDynamicLoopTap) {
          warnedDynamicLoopTap = true;
          findings.push({
            code: 'SHADER_DYNAMIC_LOOP_TEXTURE_TAP',
            severity: 'warning',
            file,
            line: t.line,
            col: t.col,
            message: `${t.value}() is called inside a dynamic loop; static tap count is a lower bound`,
          });
        }
      }
    }
  }

  if (estimatedTextureTaps > maxTextureTaps) {
    findings.push({
      code: 'SHADER_EXCESSIVE_TEXTURE_TAPS',
      severity: 'error',
      file,
      line: 1,
      col: 1,
      message: `Estimated texture taps (${estimatedTextureTaps}) exceed budget (${maxTextureTaps})`,
    });
  }

  const errorCount = findings.filter((f) => f.severity === 'error').length;
  const warningCount = findings.filter((f) => f.severity === 'warning').length;

  return {
    file,
    screenTexture: usesScreenTexture,
    estimatedTextureTaps,
    errorCount,
    warningCount,
    findings,
  };
}

function collectShaderFiles(rootDir) {
  const realRoot = fs.realpathSync(rootDir);
  const found = [];

  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const absPath = path.join(dir, ent.name);
      const stat = fs.lstatSync(absPath);
      if (stat.isSymbolicLink()) {
        throw new Pilot2DError(
          `Path containment violation: refusing symlink "${path.relative(rootDir, absPath).replaceAll('\\', '/')}"`,
          2,
          'SYMLINK_ESCAPE',
        );
      }
      if (stat.isDirectory()) {
        walk(absPath);
      } else if (stat.isFile() && ent.name.toLowerCase().endsWith('.gdshader')) {
        if (found.length >= SHADER_MAX_FILES) {
          throw new Pilot2DError(
            `Shader audit file cap exceeded (max ${SHADER_MAX_FILES} .gdshader files)`,
            2,
            'SHADER_COMPLEXITY_LIMIT',
          );
        }
        if (stat.size > SHADER_MAX_FILE_BYTES) {
          throw new Pilot2DError(
            `Shader file "${ent.name}" exceeds ${SHADER_MAX_FILE_BYTES} byte limit`,
            2,
            'SHADER_COMPLEXITY_LIMIT',
          );
        }
        const realFile = fs.realpathSync(absPath);
        const rel = path.relative(realRoot, realFile).split(path.sep).join('/');
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new Pilot2DError('Path containment violation: shader escapes project root', 2, 'SYMLINK_ESCAPE');
        }
        found.push({ absPath: realFile, relPath: rel });
      }
    }
  };

  walk(rootDir);
  return found;
}

const REF_MAX_FILES = 2000;
const REF_EXTS = new Set(['.tscn', '.tres', '.gd']);

function stripGdComments(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  let quote = null;
  while (i < len) {
    const ch = source[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function collectProjectReferenceFiles(rootDir) {
  const realRoot = fs.realpathSync(rootDir);
  const files = [];

  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const absPath = path.join(dir, ent.name);
      const stat = fs.lstatSync(absPath);
      if (stat.isSymbolicLink()) {
        // Already enforced by collectShaderFiles; keep bounded safety check
        continue;
      }
      if (stat.isDirectory()) {
        walk(absPath);
      } else if (stat.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!REF_EXTS.has(ext) || stat.size > SHADER_MAX_FILE_BYTES) continue;
        if (files.length >= REF_MAX_FILES) return;
        const realFile = fs.realpathSync(absPath);
        const rel = path.relative(realRoot, realFile).split(path.sep).join('/');
        if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
        files.push({ absPath: realFile, relPath: rel, ext });
      }
    }
  };

  walk(rootDir);
  return files;
}

function normalizeResRelPath(rawRel) {
  if (typeof rawRel !== 'string' || rawRel.length === 0) return null;
  const cleaned = rawRel.replaceAll('\\', '/');
  if (cleaned.split('/').some((seg) => seg === '..')) return null;
  const norm = path.posix.normalize(cleaned).replace(/^\.\//, '').replace(/^\/+/, '');
  if (!norm || norm === '.' || norm.startsWith('..')) return null;
  return norm;
}

function computeActiveScreenTextureShaders(rootDir, screenShaderFiles) {
  const refFiles = collectProjectReferenceFiles(rootDir);
  if (refFiles.length === 0) {
    return {
      usedReferenceGraph: false,
      activeFiles: new Set(screenShaderFiles),
      inactiveFiles: [],
    };
  }

  const byRel = new Map();
  const classToRel = new Map();
  for (const rf of refFiles) {
    const raw = fs.readFileSync(rf.absPath, 'utf8');
    const clean = rf.ext === '.gd' ? stripGdComments(raw) : raw;
    byRel.set(rf.relPath, { ...rf, text: clean });
    if (rf.ext === '.gd') {
      const m = clean.match(/^\s*class_name\s+([A-Za-z_][A-Za-z0-9_]*)\b/m);
      if (m) classToRel.set(m[1], rf.relPath);
    }
  }

  const sceneRoots = refFiles.filter((rf) => rf.ext === '.tscn' || rf.ext === '.tres').map((rf) => rf.relPath);
  const roots = new Set(sceneRoots);

  if (sceneRoots.length > 0) {
    // Also include project.godot autoload scripts as active roots
    const projGodot = path.join(rootDir, 'project.godot');
    if (fs.existsSync(projGodot)) {
      try {
        const st = fs.lstatSync(projGodot);
        if (!st.isSymbolicLink() && st.isFile() && st.size <= SHADER_MAX_FILE_BYTES) {
          const pText = fs.readFileSync(projGodot, 'utf8');
          let inAutoload = false;
          for (const line of pText.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (trimmed.startsWith('[')) {
              inAutoload = trimmed === '[autoload]';
              continue;
            }
            if (!inAutoload) continue;
            const am = trimmed.match(/res:\/\/([^"'\s]+\.gd)/i);
            const normAutoload = am ? normalizeResRelPath(am[1]) : null;
            if (normAutoload && byRel.has(normAutoload)) roots.add(normAutoload);
          }
        }
      } catch {
        // Ignore unreadable project.godot
      }
    }
  } else {
    // No .tscn/.tres files present: treat all .gd files as roots
    for (const rf of refFiles) {
      if (rf.ext === '.gd') roots.add(rf.relPath);
    }
  }

  const reachable = new Set();
  const queue = [...roots];
  while (queue.length > 0) {
    const cur = queue.pop();
    if (reachable.has(cur)) continue;
    const entry = byRel.get(cur);
    if (!entry) continue;
    reachable.add(cur);

    const text = entry.text;
    const baseDir = path.posix.dirname(cur);

    // Follow explicit res://*.gd / .tscn / .tres references
    for (const m of text.matchAll(/res:\/\/([^"'\s\)]+\.(?:gd|tscn|tres))/gi)) {
      const target = normalizeResRelPath(m[1]);
      if (target && byRel.has(target) && !reachable.has(target)) queue.push(target);
    }

    // Follow sibling script references via path_join("foo.gd")
    if (entry.ext === '.gd') {
      for (const m of text.matchAll(/path_join\s*\(\s*["']([^"']+\.gd)["']\s*\)/gi)) {
        const joined = path.posix.normalize(path.posix.join(baseDir, m[1]));
        if (byRel.has(joined) && !reachable.has(joined)) queue.push(joined);
      }
      // Follow class_name references outside string literals
      const noStrings = text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ' ');
      for (const [clsName, clsRel] of classToRel.entries()) {
        if (clsRel !== cur && !reachable.has(clsRel)) {
          const re = new RegExp(`\\b${clsName}\\b`);
          if (re.test(noStrings)) queue.push(clsRel);
        }
      }
    }
  }

  const activeFiles = new Set();
  const inactiveFiles = [];
  for (const shaderRel of screenShaderFiles) {
    const shaderBase = path.posix.basename(shaderRel);
    const needles = [
      `"res://${shaderRel}"`,
      `'res://${shaderRel}'`,
      `"${shaderRel}"`,
      `'${shaderRel}'`,
      `"${shaderBase}"`,
      `'${shaderBase}'`,
      `/${shaderBase}"`,
      `/${shaderBase}'`,
    ];
    let isActive = false;
    for (const rRel of reachable) {
      const text = byRel.get(rRel)?.text ?? '';
      if (needles.some((needle) => text.includes(needle))) {
        isActive = true;
        break;
      }
    }
    if (isActive) activeFiles.add(shaderRel);
    else inactiveFiles.push(shaderRel);
  }

  return {
    usedReferenceGraph: true,
    activeFiles,
    inactiveFiles,
  };
}

/**
 * Audit a single `.gdshader` file or recursively audit a Godot project directory.
 */
export function runShaderAudit({
  projectDir = null,
  inputPath = null,
  maxScreenTexturePasses = DEFAULT_MAX_SCREEN_TEXTURE_PASSES,
  maxTextureTaps = DEFAULT_MAX_TEXTURE_TAPS,
  outPath = null,
} = {}) {
  const hasProject = projectDir !== null && projectDir !== undefined && projectDir !== '';
  const hasInput = inputPath !== null && inputPath !== undefined && inputPath !== '';
  if (hasProject && hasInput) {
    throw new Pilot2DError('Cannot combine --project and --input; pass exactly one.', 2, 'CONFLICTING_FLAGS');
  }
  if (!hasProject && !hasInput) {
    throw new Pilot2DError('Missing required flag: pass --project <dir> or --input <file.gdshader>.', 2, 'USAGE_ERROR');
  }
  if (!Number.isInteger(maxScreenTexturePasses) || maxScreenTexturePasses < 0 || maxScreenTexturePasses > 1000) {
    throw new Pilot2DError('--max-screen-texture-passes must be an integer in [0, 1000]', 2, 'USAGE_ERROR');
  }
  if (!Number.isInteger(maxTextureTaps) || maxTextureTaps < 0 || maxTextureTaps > 10000) {
    throw new Pilot2DError('--max-texture-taps must be an integer in [0, 10000]', 2, 'USAGE_ERROR');
  }

  const mode = hasInput ? 'file' : 'project';
  let targetName = '';
  let targets = [];

  if (mode === 'file') {
    assertNoNullByte(inputPath, '--input');
    const resolved = path.resolve(inputPath);
    let stat;
    try {
      stat = fs.lstatSync(resolved);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        throw new Pilot2DError('Shader file not found for --input', 2, 'ENOENT');
      }
      throw new Pilot2DError(`Cannot inspect --input (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
    }
    if (stat.isSymbolicLink()) {
      throw new Pilot2DError('Path containment violation: refusing symlink for --input', 2, 'SYMLINK_ESCAPE');
    }
    if (!stat.isFile()) {
      throw new Pilot2DError('Expected regular .gdshader file for --input', 2, 'NOT_FILE');
    }
    if (!resolved.toLowerCase().endsWith('.gdshader')) {
      throw new Pilot2DError('Input file must end with .gdshader', 2, 'INVALID_EXTENSION');
    }
    if (stat.size > SHADER_MAX_FILE_BYTES) {
      throw new Pilot2DError(
        `Shader file exceeds ${SHADER_MAX_FILE_BYTES} byte limit`,
        2,
        'SHADER_COMPLEXITY_LIMIT',
      );
    }
    targetName = path.basename(resolved);
    targets = [{ absPath: resolved, relPath: targetName }];
  } else {
    assertNoNullByte(projectDir, '--project');
    const resolvedDir = path.resolve(projectDir);
    let stat;
    try {
      stat = fs.lstatSync(resolvedDir);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        throw new Pilot2DError('Project directory not found for --project', 2, 'ENOENT');
      }
      throw new Pilot2DError(`Cannot inspect --project (${err?.code || 'unknown'})`, 2, 'IO_ERROR');
    }
    if (stat.isSymbolicLink()) {
      throw new Pilot2DError('Path containment violation: refusing symlink for --project', 2, 'SYMLINK_ESCAPE');
    }
    if (!stat.isDirectory()) {
      throw new Pilot2DError('Expected directory for --project', 2, 'NOT_DIR');
    }
    targetName = path.basename(resolvedDir);
    targets = collectShaderFiles(resolvedDir);
  }

  const shaders = [];
  const findings = [];
  const warnings = [];
  let screenTexturePasses = 0;
  let totalTextureTaps = 0;
  let maxShaderTextureTaps = 0;

  for (const target of targets) {
    const source = fs.readFileSync(target.absPath, 'utf8');
    const res = auditShaderSource(source, { file: target.relPath, maxTextureTaps });
    shaders.push({
      file: res.file,
      screenTexture: res.screenTexture,
      estimatedTextureTaps: res.estimatedTextureTaps,
      errorCount: res.errorCount,
      warningCount: res.warningCount,
    });
    if (res.screenTexture) screenTexturePasses += 1;
    totalTextureTaps += res.estimatedTextureTaps;
    if (res.estimatedTextureTaps > maxShaderTextureTaps) {
      maxShaderTextureTaps = res.estimatedTextureTaps;
    }
    for (const f of res.findings) findings.push(f);
  }

  const screenShaderFiles = shaders.filter((s) => s.screenTexture).map((s) => s.file);
  let activeScreenTexturePasses = screenShaderFiles.length;
  let firstActiveScreen = screenShaderFiles[0] ?? (targetName || 'shader.gdshader');

  if (mode === 'project' && screenShaderFiles.length > 0) {
    const resolvedDir = path.resolve(projectDir);
    const refCheck = computeActiveScreenTextureShaders(resolvedDir, screenShaderFiles);
    activeScreenTexturePasses = refCheck.activeFiles.size;
    if (refCheck.activeFiles.size > 0) {
      firstActiveScreen = [...refCheck.activeFiles][0];
    }
    if (refCheck.usedReferenceGraph) {
      for (const inactiveRel of refCheck.inactiveFiles) {
        warnings.push(
          `Unreferenced screen-texture shader "${inactiveRel}" is not active in scenes/scripts and was excluded from SHADER_SCREEN_TEXTURE_BUDGET`,
        );
      }
    }
  }
  screenTexturePasses = activeScreenTexturePasses;

  if (activeScreenTexturePasses > maxScreenTexturePasses) {
    findings.push({
      code: 'SHADER_SCREEN_TEXTURE_BUDGET',
      severity: 'error',
      file: firstActiveScreen,
      line: 1,
      col: 1,
      message: `Distinct shaders using hint_screen_texture/SCREEN_TEXTURE (${activeScreenTexturePasses}) exceed budget (${maxScreenTexturePasses})`,
    });
  }

  const errorCount = findings.filter((f) => f.severity === 'error').length;
  const warningCount = findings.filter((f) => f.severity === 'warning').length;
  const ok = errorCount === 0;

  const report = {
    $schema: SHADER_AUDIT_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    ok,
    mode,
    targetName,
    limits: {
      maxScreenTexturePasses,
      maxTextureTaps,
    },
    summary: {
      filesAudited: shaders.length,
      screenTexturePasses,
      totalTextureTaps,
      maxShaderTextureTaps,
      errorCount,
      warningCount,
    },
    shaders,
    findings: findings.slice(0, 2000),
    warnings: warnings.slice(0, 200),
  };

  const validation = validateShaderAuditReport(report);
  if (!validation.ok) {
    throw new Pilot2DError(
      `Generated shader-audit-report failed schema validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'INVALID_SHADER_AUDIT_REPORT',
    );
  }

  if (outPath) {
    assertNoNullByte(outPath, '--out');
    const resolvedOut = path.resolve(outPath);
    const outDir = path.dirname(resolvedOut);
    const outName = path.basename(resolvedOut);
    ensureDir(outDir);
    resolveContainedPath(outDir, outName, { mustExist: false, rejectSymlinkLeaf: true });
    writeFileContained(outDir, outName, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  return {
    ok,
    exitCode: ok ? 0 : 1,
    report,
  };
}
