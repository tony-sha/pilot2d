import fs from 'node:fs';
import path from 'node:path';
import {
  assertNoNullByte,
  parseSafeJson,
  Pilot2DError,
  readJsonFileSafe,
  resolveContainedPath,
} from '../security/safe-io.mjs';
import {
  BUILTIN_BANNED_TERMS_EN,
  BUILTIN_BANNED_TERMS_ZH,
  DE_AI_REPORT_SCHEMA_URI,
  DE_AI_RULES_SCHEMA_URI,
  DEFAULT_IGNORE_GLOBS,
  DEFAULT_SCAN_GLOBS,
  DEFAULT_STRUCTURAL_RULES,
  isSafeRegexPattern,
  validateDeAiReport,
  validateDeAiRules,
} from '../schema/de-ai.mjs';

const ALWAYS_SKIP_DIRS = new Set(['.git', '.godot', 'node_modules']);
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/g;
const META_HINT_ZH_RE = /(例如|比如|注：|注:|提示|说明|机制|保底|设计|即指|用于|表示|可按|点击|切换|用于提示|系统将|玩家可)/;
const META_HINT_EN_RE = /\b(e\.g\.|i\.e\.|note:|tip:|hint:|mechanic|pity|softlock|onboarding|tooltip|press\s+\w+|click\s+\w+|toggle\s+\w+|debug)\b/i;

/**
 * Non-backtracking O(m * n) two-pointer wildcard matcher for a single path segment (`*`, `?`).
 */
function matchSegmentWildcard(pat, str) {
  let pi = 0;
  let si = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (si < str.length) {
    if (pi < pat.length && (pat[pi] === '?' || pat[pi] === str[si])) {
      pi += 1;
      si += 1;
    } else if (pi < pat.length && pat[pi] === '*') {
      starIdx = pi;
      matchIdx = si;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      si = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pat.length && pat[pi] === '*') {
    pi += 1;
  }
  return pi === pat.length;
}

/**
 * Strictly polynomial O(G * P) non-backtracking glob matcher supporting `**`, `*`, and `?`.
 * Immune to ReDoS on pathological globs with repeated `*` or double-star segments.
 */
export function matchGlob(glob, relPath) {
  const gRaw = String(glob ?? '');
  const pRaw = String(relPath ?? '');
  if (!gRaw) return false;
  if (gRaw === pRaw) return true;

  const gSegs = gRaw.split('/');
  const pSegs = pRaw.split('/');
  const gLen = gSegs.length;
  const pLen = pSegs.length;

  // dp[i][j] = whether gSegs[0..i-1] matches pSegs[0..j-1]
  let prev = new Uint8Array(pLen + 1);
  prev[0] = 1;

  for (let i = 1; i <= gLen; i += 1) {
    const gSeg = gSegs[i - 1];
    const curr = new Uint8Array(pLen + 1);
    if (gSeg === '**') {
      // ** matches zero or more path segments
      curr[0] = prev[0];
      for (let j = 1; j <= pLen; j += 1) {
        curr[j] = prev[j] || curr[j - 1];
      }
    } else {
      for (let j = 1; j <= pLen; j += 1) {
        if (prev[j - 1] && matchSegmentWildcard(gSeg, pSegs[j - 1])) {
          curr[j] = 1;
        }
      }
    }
    prev = curr;
  }

  return prev[pLen] === 1;
}

function escapeRegExp(str) {
  return str.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeSlug(projectDir) {
  const base = path.basename(path.resolve(projectDir));
  const cleaned = base
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, '-')
    .replaceAll(/\.{2,}/g, '.')
    .replaceAll(/^[._-]+|[._-]+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'project';
}

function truncateSnippet(str, maxLen = 160) {
  const single = String(str ?? '').replaceAll(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 3)}...`;
}

function redactPossibleHostPath(text) {
  return String(text ?? '')
    .replaceAll(/\/Users\/[^\s"'`)]+/g, '<host-path>')
    .replaceAll(/\/home\/[^\s"'`)]+/g, '<host-path>');
}

/**
 * Extract all string values from a JSON document with exact 1-based line numbers.
 * Calls `parseSafeJson` first to enforce size limits, syntax validity, and prototype pollution guards.
 */
export function extractJsonStringsWithLines(rawText, sourceLabel = 'JSON') {
  parseSafeJson(rawText, sourceLabel);
  const results = [];
  const len = rawText.length;
  let pos = 0;
  let line = 1;

  const advance = () => {
    const ch = rawText[pos];
    pos += 1;
    if (ch === '\n') line += 1;
    return ch;
  };

  const skipWs = () => {
    while (pos < len) {
      const ch = rawText[pos];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        advance();
      } else {
        break;
      }
    }
  };

  const readStringToken = () => {
    const startLine = line;
    const startPos = pos;
    advance(); // opening '"'
    while (pos < len) {
      const ch = advance();
      if (ch === '\\') {
        if (pos < len) advance();
        continue;
      }
      if (ch === '"') {
        const rawLit = rawText.slice(startPos, pos);
        const value = JSON.parse(rawLit);
        return { value, line: startLine };
      }
    }
    return { value: '', line: startLine };
  };

  const walkValue = () => {
    skipWs();
    if (pos >= len) return;
    const ch = rawText[pos];
    if (ch === '"') {
      const tok = readStringToken();
      results.push({ text: tok.value, line: tok.line });
      return;
    }
    if (ch === '{') {
      advance();
      skipWs();
      if (rawText[pos] === '}') {
        advance();
        return;
      }
      while (pos < len) {
        skipWs();
        if (rawText[pos] === '"') {
          readStringToken(); // object key (not scanned as player-facing prose)
        }
        skipWs();
        if (rawText[pos] === ':') advance();
        walkValue();
        skipWs();
        if (rawText[pos] === ',') {
          advance();
          continue;
        }
        if (rawText[pos] === '}') {
          advance();
          break;
        }
        advance();
      }
      return;
    }
    if (ch === '[') {
      advance();
      skipWs();
      if (rawText[pos] === ']') {
        advance();
        return;
      }
      while (pos < len) {
        walkValue();
        skipWs();
        if (rawText[pos] === ',') {
          advance();
          continue;
        }
        if (rawText[pos] === ']') {
          advance();
          break;
        }
        advance();
      }
      return;
    }
    // primitive (number, true, false, null)
    while (pos < len && !/[\s,\]}]/.test(rawText[pos])) {
      advance();
    }
  };

  walkValue();
  return results;
}

/**
 * Unescape common quoted string literal escapes from GDScript / TSCN / INI.
 */
function unescapeQuoted(inner) {
  return inner
    .replaceAll('\\n', '\n')
    .replaceAll('\\r', '\r')
    .replaceAll('\\t', '\t')
    .replaceAll('\\"', '"')
    .replaceAll("\\'", "'")
    .replaceAll('\\\\', '\\');
}

function isResourceOrUidString(str) {
  const t = str.trim();
  return (
    t.startsWith('res://') ||
    t.startsWith('uid://') ||
    t.startsWith('user://') ||
    t.startsWith('/root/')
  );
}

/**
 * Extract quoted string literals from GDScript (`.gd`) using a deterministic
 * character-by-character state machine.
 * Skips `#` comment lines and trailing `# ...` comments outside quotes,
 * and handles closing + immediately reopening triple-quoted strings on the same line.
 */
export function extractGdScriptStrings(rawText) {
  const results = [];
  const text = String(rawText ?? '');
  const len = text.length;

  const STATE_NORMAL = 0;
  const STATE_COMMENT = 1;
  const STATE_SINGLE = 2;
  const STATE_DOUBLE = 3;
  const STATE_TRIPLE_SINGLE = 4;
  const STATE_TRIPLE_DOUBLE = 5;

  let state = STATE_NORMAL;
  let line = 1;
  let strStartLine = 1;
  let buf = '';
  let i = 0;

  const emitString = (decoded) => {
    if (decoded.length > 0 && !isResourceOrUidString(decoded)) {
      results.push({ text: decoded, line: strStartLine });
    }
  };

  while (i < len) {
    const ch = text[i];

    if (state === STATE_NORMAL) {
      if (ch === '\n') {
        line += 1;
        i += 1;
      } else if (ch === '#') {
        state = STATE_COMMENT;
        i += 1;
      } else if (ch === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
        state = STATE_TRIPLE_DOUBLE;
        strStartLine = line;
        buf = '';
        i += 3;
      } else if (ch === "'" && text[i + 1] === "'" && text[i + 2] === "'") {
        state = STATE_TRIPLE_SINGLE;
        strStartLine = line;
        buf = '';
        i += 3;
      } else if (ch === '"') {
        state = STATE_DOUBLE;
        strStartLine = line;
        buf = '';
        i += 1;
      } else if (ch === "'") {
        state = STATE_SINGLE;
        strStartLine = line;
        buf = '';
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }

    if (state === STATE_COMMENT) {
      if (ch === '\n') {
        line += 1;
        state = STATE_NORMAL;
      }
      i += 1;
      continue;
    }

    if (state === STATE_DOUBLE || state === STATE_SINGLE) {
      const quote = state === STATE_DOUBLE ? '"' : "'";
      if (ch === '\\' && i + 1 < len) {
        const next = text[i + 1];
        if (next === '\n') line += 1;
        buf += ch + next;
        i += 2;
      } else if (ch === quote) {
        emitString(unescapeQuoted(buf));
        buf = '';
        state = STATE_NORMAL;
        i += 1;
      } else if (ch === '\n') {
        // Unterminated single-line string resets cleanly at newline
        emitString(unescapeQuoted(buf));
        buf = '';
        state = STATE_NORMAL;
        line += 1;
        i += 1;
      } else {
        buf += ch;
        i += 1;
      }
      continue;
    }

    // STATE_TRIPLE_DOUBLE or STATE_TRIPLE_SINGLE
    const quote = state === STATE_TRIPLE_DOUBLE ? '"' : "'";
    if (ch === '\\' && i + 1 < len) {
      const next = text[i + 1];
      if (next === '\n') line += 1;
      buf += ch + next;
      i += 2;
    } else if (ch === quote && text[i + 1] === quote && text[i + 2] === quote) {
      emitString(buf);
      buf = '';
      state = STATE_NORMAL;
      i += 3;
    } else {
      if (ch === '\n') line += 1;
      if (ch !== '\r') buf += ch;
      i += 1;
    }
  }

  return results;
}

/**
 * Extract quoted property string values from Godot `.tscn` scene files,
 * skipping `;` comments, resource header sections, and `res://`/`uid://` paths.
 */
export function extractTscnStrings(rawText) {
  const results = [];
  const lines = rawText.split(/\r?\n/);
  let inSkippedSection = false;
  let inMultilineProp = false;
  let propStartLine = 1;
  let propBuf = '';

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i];

    if (inMultilineProp) {
      let k = 0;
      let closed = false;
      while (k < line.length) {
        if (line[k] === '\\' && k + 1 < line.length) {
          propBuf += line[k] + line[k + 1];
          k += 2;
          continue;
        }
        if (line[k] === '"') {
          closed = true;
          break;
        }
        propBuf += line[k];
        k += 1;
      }
      if (closed) {
        const decoded = unescapeQuoted(propBuf);
        if (decoded.length > 0 && !isResourceOrUidString(decoded)) {
          results.push({ text: decoded, line: propStartLine });
        }
        inMultilineProp = false;
        propBuf = '';
      } else {
        propBuf += '\n';
      }
      continue;
    }

    const trimmed = line.trimStart();
    if (trimmed.length === 0 || trimmed.startsWith(';')) {
      continue;
    }
    if (trimmed.startsWith('[')) {
      inSkippedSection =
        trimmed.startsWith('[gd_scene') ||
        trimmed.startsWith('[ext_resource') ||
        trimmed.startsWith('[sub_resource') ||
        trimmed.startsWith('[connection');
      continue;
    }
    if (inSkippedSection) {
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx < 0) continue;
    const propName = line.slice(0, eqIdx).trim();
    const rhs = line.slice(eqIdx + 1).trimStart();
    // Skip resource references and node metadata identifiers
    if (
      propName === 'script' ||
      propName === 'texture' ||
      propName === 'shader' ||
      propName === 'node_paths' ||
      rhs.startsWith('ExtResource(') ||
      rhs.startsWith('SubResource(') ||
      rhs.startsWith('NodePath(')
    ) {
      continue;
    }

    let pos = 0;
    while (pos < rhs.length) {
      if (rhs[pos] === ';') break;
      if (rhs[pos] === '"') {
        pos += 1;
        let buf = '';
        let closed = false;
        while (pos < rhs.length) {
          if (rhs[pos] === '\\' && pos + 1 < rhs.length) {
            buf += rhs[pos] + rhs[pos + 1];
            pos += 2;
            continue;
          }
          if (rhs[pos] === '"') {
            pos += 1;
            closed = true;
            break;
          }
          buf += rhs[pos];
          pos += 1;
        }
        if (closed) {
          const decoded = unescapeQuoted(buf);
          if (decoded.length > 0 && !isResourceOrUidString(decoded)) {
            results.push({ text: decoded, line: lineNo });
          }
        } else {
          inMultilineProp = true;
          propStartLine = lineNo;
          propBuf = `${buf}\n`;
          break;
        }
        continue;
      }
      pos += 1;
    }
  }

  return results;
}

/**
 * Extract quoted string values from `project.godot`, skipping `;` comments and `res://`/`uid://` paths.
 */
export function extractProjectGodotStrings(rawText) {
  const results = [];
  const lines = rawText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i];
    const trimmed = line.trimStart();
    if (trimmed.length === 0 || trimmed.startsWith(';') || trimmed.startsWith('[')) {
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx < 0) continue;
    const rhs = line.slice(eqIdx + 1);
    let pos = 0;
    while (pos < rhs.length) {
      if (rhs[pos] === ';') break;
      if (rhs[pos] === '"') {
        pos += 1;
        let buf = '';
        while (pos < rhs.length) {
          if (rhs[pos] === '\\' && pos + 1 < rhs.length) {
            buf += rhs[pos] + rhs[pos + 1];
            pos += 2;
            continue;
          }
          if (rhs[pos] === '"') {
            pos += 1;
            break;
          }
          buf += rhs[pos];
          pos += 1;
        }
        const decoded = unescapeQuoted(buf);
        if (
          decoded.length > 0 &&
          !isResourceOrUidString(decoded) &&
          !decoded.startsWith('*res://')
        ) {
          results.push({ text: decoded, line: lineNo });
        }
        continue;
      }
      pos += 1;
    }
  }

  return results;
}

function isAllowlisted(allowEntries, relFile, fullText, matched) {
  for (const entry of allowEntries) {
    if (typeof entry === 'string') {
      if (entry === matched || entry === fullText) return true;
    } else if (matchGlob(entry.fileGlob, relFile) && (entry.term === matched || fullText.includes(entry.term))) {
      return true;
    }
  }
  return false;
}

const CJK_IDEOGRAPH_RE = /[\u4e00-\u9fff]/;
const WS_CHAR_RE = /\s/;
const MAX_COMPACT_CHAIN_SEGMENT_LEN = 24;

function isSeparatorMiddleDot(text, idx) {
  const prev = idx > 0 ? text[idx - 1] : '';
  const next = idx + 1 < text.length ? text[idx + 1] : '';
  if ((prev && WS_CHAR_RE.test(prev)) || (next && WS_CHAR_RE.test(next))) {
    return { qualifies: true, hasWs: true };
  }
  // Ignore spaceless CJK-to-CJK transliterated foreign names in prose (e.g. "阿兰·图灵").
  const flankedByCjk =
    prev !== '' && next !== '' && CJK_IDEOGRAPH_RE.test(prev) && CJK_IDEOGRAPH_RE.test(next);
  return { qualifies: !flankedByCjk, hasWs: false };
}

function detectChainedMiddleDots(text, maxChainedDots) {
  const candidates = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== '·' && ch !== '•') continue;
    const info = isSeparatorMiddleDot(text, i);
    if (info.qualifies) {
      candidates.push({ idx: i, hasWs: info.hasWs });
    }
  }
  if (candidates.length <= maxChainedDots) return null;

  const sepPositions = [];
  for (let k = 0; k < candidates.length; k += 1) {
    const cand = candidates[k];
    if (cand.hasWs) {
      sepPositions.push(cand.idx);
      continue;
    }
    const leftBound = k > 0 ? candidates[k - 1].idx + 1 : 0;
    const rightBound = k + 1 < candidates.length ? candidates[k + 1].idx : text.length;
    const leftSegLen = text.slice(leftBound, cand.idx).trim().length;
    const rightSegLen = text.slice(cand.idx + 1, rightBound).trim().length;
    if (leftSegLen <= MAX_COMPACT_CHAIN_SEGMENT_LEN && rightSegLen <= MAX_COMPACT_CHAIN_SEGMENT_LEN) {
      sepPositions.push(cand.idx);
    }
  }
  if (sepPositions.length <= maxChainedDots) return null;

  const nonEmptySegments = [];
  let cursor = 0;
  for (const pos of sepPositions) {
    const seg = text.slice(cursor, pos).trim();
    if (seg.length > 0) nonEmptySegments.push(seg);
    cursor = pos + 1;
  }
  const tail = text.slice(cursor).trim();
  if (tail.length > 0) nonEmptySegments.push(tail);

  if (nonEmptySegments.length >= maxChainedDots + 2) {
    return `${sepPositions.length} middle-dots (${nonEmptySegments.length} segments)`;
  }
  return null;
}

function detectMetaParenthetical(text, minCjkChars, minAsciiChars) {
  const parenRe = /（([^（）]+)）|\(([^()]+)\)/g;
  for (const m of text.matchAll(parenRe)) {
    const inner = (m[1] ?? m[2] ?? '').trim();
    if (!inner) continue;
    const cjkCount = (inner.match(CJK_CHAR_RE) || []).length;
    const asciiCount = inner.replaceAll(/[^\x20-\x7e]/g, '').length;
    const hasMetaHint = META_HINT_ZH_RE.test(inner) || META_HINT_EN_RE.test(inner);
    if (cjkCount >= minCjkChars && (hasMetaHint || cjkCount >= Math.ceil(minCjkChars * 1.5))) {
      return truncateSnippet(m[0], 100);
    }
    if (asciiCount >= minAsciiChars && (hasMetaHint || asciiCount >= Math.ceil(minAsciiChars * 1.5))) {
      return truncateSnippet(m[0], 100);
    }
  }
  return null;
}

function loadRules({ resolvedProject, rulesPath = null, rules = null }) {
  let rawRules = null;
  let rulesSource = 'builtin';

  if (rules !== null && rules !== undefined) {
    rawRules = rules;
    rulesSource = 'inline';
  } else if (rulesPath !== null && rulesPath !== undefined) {
    assertNoNullByte(rulesPath, 'rules file path');
    rawRules = readJsonFileSafe(rulesPath);
    rulesSource = path.basename(rulesPath);
  } else {
    const defaultRel = 'pilot2d/de-ai-rules.json';
    const candidate = resolveContainedPath(resolvedProject, defaultRel, {
      mustExist: false,
      rejectSymlinkLeaf: false,
    });
    if (fs.existsSync(candidate)) {
      rawRules = readJsonFileSafe(candidate);
      rulesSource = defaultRel;
    }
  }

  if (rawRules === null) {
    return {
      rulesSource: 'builtin',
      extendsBuiltin: true,
      bannedTerms: [],
      bannedRegexes: [],
      allowlist: [],
      scanGlobs: [...DEFAULT_SCAN_GLOBS],
      ignoreGlobs: [...DEFAULT_IGNORE_GLOBS],
      structuralRules: {
        chainedMiddleDots: { ...DEFAULT_STRUCTURAL_RULES.chainedMiddleDots },
        metaParenthetical: { ...DEFAULT_STRUCTURAL_RULES.metaParenthetical },
      },
    };
  }

  // Explicitly catch unsafe/invalid regexes with INVALID_REGEX exit 2
  if (Array.isArray(rawRules?.bannedRegexes)) {
    for (let i = 0; i < rawRules.bannedRegexes.length; i += 1) {
      const entry = rawRules.bannedRegexes[i];
      const pattern = typeof entry === 'string' ? entry : entry?.pattern;
      const flags = typeof entry === 'string' ? '' : (entry?.flags ?? '');
      const check = isSafeRegexPattern(pattern, flags);
      if (!check.ok) {
        throw new Pilot2DError(
          `Invalid or unsafe custom regex at /bannedRegexes/${i}: ${check.reason}`,
          2,
          'INVALID_REGEX',
        );
      }
    }
  }

  const validated = validateDeAiRules(rawRules);
  if (!validated.ok) {
    const err = new Pilot2DError(
      `Invalid de-ai rules (${validated.errors.length} error(s))`,
      2,
      'INVALID_RULES',
    );
    err.validationErrors = validated.errors;
    throw err;
  }

  return {
    rulesSource,
    extendsBuiltin: rawRules.extendsBuiltin !== false,
    bannedTerms: rawRules.bannedTerms ?? [],
    bannedRegexes: rawRules.bannedRegexes ?? [],
    allowlist: rawRules.allowlist ?? [],
    scanGlobs: rawRules.scanGlobs ?? [...DEFAULT_SCAN_GLOBS],
    ignoreGlobs: rawRules.ignoreGlobs ?? [...DEFAULT_IGNORE_GLOBS],
    structuralRules: {
      chainedMiddleDots: {
        enabled:
          rawRules.structuralRules?.chainedMiddleDots?.enabled ??
          DEFAULT_STRUCTURAL_RULES.chainedMiddleDots.enabled,
        maxChainedDots:
          rawRules.structuralRules?.chainedMiddleDots?.maxChainedDots ??
          DEFAULT_STRUCTURAL_RULES.chainedMiddleDots.maxChainedDots,
      },
      metaParenthetical: {
        enabled:
          rawRules.structuralRules?.metaParenthetical?.enabled ??
          DEFAULT_STRUCTURAL_RULES.metaParenthetical.enabled,
        minCjkChars:
          rawRules.structuralRules?.metaParenthetical?.minCjkChars ??
          DEFAULT_STRUCTURAL_RULES.metaParenthetical.minCjkChars,
        minAsciiChars:
          rawRules.structuralRules?.metaParenthetical?.minAsciiChars ??
          DEFAULT_STRUCTURAL_RULES.metaParenthetical.minAsciiChars,
      },
    },
  };
}

function collectFilesSafe(resolvedProject, scanGlobs, ignoreGlobs) {
  const realRoot = fs.realpathSync(resolvedProject);
  const collected = [];

  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (ALWAYS_SKIP_DIRS.has(entry.name)) continue;
      const absPath = path.join(dir, entry.name);
      const relPosix = path.relative(resolvedProject, absPath).split(path.sep).join('/');
      const stat = fs.lstatSync(absPath);

      if (stat.isSymbolicLink()) {
        if (ignoreGlobs.some((g) => matchGlob(g, relPosix))) continue;
        let realTarget;
        try {
          realTarget = fs.realpathSync(absPath);
        } catch {
          throw new Pilot2DError(
            `Path containment violation: dangling symlink "${relPosix}" in project directory`,
            2,
            'SYMLINK_ESCAPE',
          );
        }
        const relCheck = path.relative(realRoot, realTarget);
        if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          throw new Pilot2DError(
            `Path containment violation: symlink "${relPosix}" escapes project directory`,
            2,
            'SYMLINK_ESCAPE',
          );
        }
        // Internal symlinks are skipped to avoid duplicate scanning or cycles
        continue;
      }

      if (stat.isDirectory()) {
        if (ignoreGlobs.some((g) => matchGlob(g, relPosix) || matchGlob(g, `${relPosix}/`))) continue;
        walk(absPath);
      } else if (stat.isFile()) {
        if (ignoreGlobs.some((g) => matchGlob(g, relPosix))) continue;
        if (!scanGlobs.some((g) => matchGlob(g, relPosix))) continue;
        resolveContainedPath(resolvedProject, relPosix, { mustExist: true });
        collected.push({ relPosix, absPath });
      }
    }
  }

  walk(resolvedProject);
  return collected;
}

/**
 * Run genre-agnostic de-AI prose & UI anti-pattern lint against a Godot 4 project.
 * Returns `{ ok, exitCode, report }` where `exitCode` is `0` (clean) or `1` (findings).
 */
export function lintDeAi({ projectDir, rulesPath = null, rules = null } = {}) {
  assertNoNullByte(projectDir, 'project directory');
  const resolvedProject = path.resolve(projectDir);
  let projStat;
  try {
    projStat = fs.statSync(resolvedProject);
  } catch (err) {
    throw new Pilot2DError(`Project directory not found: "${path.basename(resolvedProject)}"`, 2, 'ENOENT');
  }
  if (!projStat.isDirectory()) {
    throw new Pilot2DError('Project path is not a directory', 2, 'NOT_DIR');
  }

  const loaded = loadRules({ resolvedProject, rulesPath, rules });
  const allowEntries = loaded.allowlist.map((entry) =>
    typeof entry === 'string'
      ? entry
      : { fileGlob: entry.fileGlob, term: entry.term },
  );

  // Compile term and regex matchers
  const termMatchers = [];
  if (loaded.extendsBuiltin) {
    BUILTIN_BANNED_TERMS_ZH.forEach((term, idx) => {
      termMatchers.push({
        ruleId: `builtin-zh-${idx + 1}`,
        category: 'term-zh',
        term,
        test: (text) => (text.includes(term) ? term : null),
      });
    });
    BUILTIN_BANNED_TERMS_EN.forEach((term, idx) => {
      const re = new RegExp(`\\b${escapeRegExp(term)}\\b`, 'i');
      termMatchers.push({
        ruleId: `builtin-en-${idx + 1}`,
        category: 'term-en',
        term,
        test: (text) => {
          const m = text.match(re);
          return m ? m[0] : null;
        },
      });
    });
  }
  loaded.bannedTerms.forEach((term, idx) => {
    const isAsciiOnly = /^[\x20-\x7e]+$/.test(term);
    if (isAsciiOnly) {
      const re = new RegExp(
        /^[A-Za-z0-9]/.test(term) && /[A-Za-z0-9]$/.test(term)
          ? `\\b${escapeRegExp(term)}\\b`
          : escapeRegExp(term),
        'i',
      );
      termMatchers.push({
        ruleId: `custom-term-${idx + 1}`,
        category: 'term-custom',
        term,
        test: (text) => {
          const m = text.match(re);
          return m ? m[0] : null;
        },
      });
    } else {
      termMatchers.push({
        ruleId: `custom-term-${idx + 1}`,
        category: 'term-custom',
        term,
        test: (text) => (text.includes(term) ? term : null),
      });
    }
  });

  const regexMatchers = loaded.bannedRegexes.map((entry, idx) => {
    const pattern = typeof entry === 'string' ? entry : entry.pattern;
    const flags = typeof entry === 'string' ? '' : (entry.flags ?? '');
    const ruleId = typeof entry === 'object' && entry.id ? entry.id : `custom-regex-${idx + 1}`;
    return {
      ruleId,
      category: 'regex',
      re: new RegExp(pattern, flags),
    };
  });

  const files = collectFilesSafe(resolvedProject, loaded.scanGlobs, loaded.ignoreGlobs);
  const findings = [];

  for (const fileInfo of files) {
    const { relPosix, absPath } = fileInfo;
    const rawText = fs.readFileSync(absPath, 'utf8');
    const baseName = path.posix.basename(relPosix);
    const ext = path.posix.extname(relPosix).toLowerCase();

    let entries = [];
    if (ext === '.json') {
      entries = extractJsonStringsWithLines(rawText, relPosix);
    } else if (ext === '.gd') {
      entries = extractGdScriptStrings(rawText);
    } else if (ext === '.tscn') {
      entries = extractTscnStrings(rawText);
    } else if (baseName === 'project.godot') {
      entries = extractProjectGodotStrings(rawText);
    } else {
      // Fallback: plain text line scan
      rawText.split(/\r?\n/).forEach((ln, idx) => {
        if (ln.trim().length > 0) entries.push({ text: ln, line: idx + 1 });
      });
    }

    for (const item of entries) {
      const text = item.text;
      if (!text || text.trim().length === 0) continue;

      for (const tm of termMatchers) {
        const hit = tm.test(text);
        if (hit && !isAllowlisted(allowEntries, relPosix, text, tm.term) && !isAllowlisted(allowEntries, relPosix, text, hit)) {
          findings.push({
            file: relPosix,
            line: item.line,
            ruleId: tm.ruleId,
            category: tm.category,
            severity: 'error',
            matched: redactPossibleHostPath(hit),
            snippet: redactPossibleHostPath(truncateSnippet(text)),
          });
        }
      }

      for (const rm of regexMatchers) {
        const m = text.match(rm.re);
        if (m && !isAllowlisted(allowEntries, relPosix, text, m[0])) {
          findings.push({
            file: relPosix,
            line: item.line,
            ruleId: rm.ruleId,
            category: 'regex',
            severity: 'error',
            matched: redactPossibleHostPath(m[0]),
            snippet: redactPossibleHostPath(truncateSnippet(text)),
          });
        }
      }

      if (loaded.structuralRules.chainedMiddleDots.enabled) {
        const dotHit = detectChainedMiddleDots(text, loaded.structuralRules.chainedMiddleDots.maxChainedDots);
        if (dotHit && !isAllowlisted(allowEntries, relPosix, text, 'chained-middle-dots')) {
          findings.push({
            file: relPosix,
            line: item.line,
            ruleId: 'chained-middle-dots',
            category: 'structural',
            severity: 'error',
            matched: dotHit,
            snippet: redactPossibleHostPath(truncateSnippet(text)),
          });
        }
      }

      if (loaded.structuralRules.metaParenthetical.enabled) {
        const mpHit = detectMetaParenthetical(
          text,
          loaded.structuralRules.metaParenthetical.minCjkChars,
          loaded.structuralRules.metaParenthetical.minAsciiChars,
        );
        if (mpHit && !isAllowlisted(allowEntries, relPosix, text, 'meta-parenthetical')) {
          findings.push({
            file: relPosix,
            line: item.line,
            ruleId: 'meta-parenthetical',
            category: 'structural',
            severity: 'error',
            matched: redactPossibleHostPath(mpHit),
            snippet: redactPossibleHostPath(truncateSnippet(text)),
          });
        }
      }
    }
  }

  const report = {
    $schema: DE_AI_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    ok: findings.length === 0,
    projectSlug: sanitizeSlug(resolvedProject),
    rulesSource: loaded.rulesSource,
    extendsBuiltin: loaded.extendsBuiltin,
    filesScanned: files.length,
    findingsCount: findings.length,
    findings,
    createdAt: new Date().toISOString(),
  };

  const validation = validateDeAiReport(report);
  if (!validation.ok) {
    throw new Pilot2DError(
      `Internal de-ai report schema failure: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`,
      2,
      'INTERNAL_ERROR',
    );
  }

  return {
    ok: report.ok,
    exitCode: report.ok ? 0 : 1,
    report,
  };
}

export { DE_AI_RULES_SCHEMA_URI, DE_AI_REPORT_SCHEMA_URI };
