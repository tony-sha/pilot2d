import { containsHostPath } from './export.mjs';
import {
  checkNoPollution,
  checkNumberRange,
  checkUnknownKeys,
  createErrorCollector,
  isNonEmptyString,
  isPlainObject,
  isSafeRelativePath,
  joinPointer,
} from './validator.mjs';

export const DE_AI_RULES_SCHEMA_URI = 'pilot2d://schemas/de-ai-rules/v1';
export const DE_AI_REPORT_SCHEMA_URI = 'pilot2d://schemas/de-ai-report/v1';

export const MAX_CUSTOM_REGEX_LENGTH = 256;

export const BUILTIN_BANNED_TERMS_ZH = Object.freeze([
  '唯一解',
  '扁平混池',
  '无分类提示',
  '三层反转',
  '表层陷阱',
  '进阶陷阱',
  '二层陷阱',
  '终极回旋镖',
  '绝不卡关',
  '保底为 0',
  '保底机制',
  '证伪闭合',
  '核心循环',
  '正反馈闭环',
  '数值通胀',
  '机制教学',
  '防呆设计',
  '容错机制',
  '设计意图',
  '分层引导',
]);

export const BUILTIN_BANNED_TERMS_EN = Object.freeze([
  'unique solution',
  'never softlocks',
  'guaranteed not to softlock',
  'pity counter',
  'core gameplay loop',
  'flat mixed pool',
  'tier-1 trap',
  'tier-2 trap',
  'ultimate boomerang',
  'falsification closure',
  'onboarding funnel',
  'meta-narrative',
]);

export const DEFAULT_SCAN_GLOBS = Object.freeze([
  'data/**/*.json',
  'scripts/**/*.gd',
  'scenes/**/*.tscn',
  'project.godot',
]);

export const DEFAULT_IGNORE_GLOBS = Object.freeze([
  'pilot2d/**',
  'tests/**',
  'docs/**',
  'addons/pilot2d_runtime/**',
  '.git/**',
  '.godot/**',
]);

export const DEFAULT_STRUCTURAL_RULES = Object.freeze({
  chainedMiddleDots: Object.freeze({
    enabled: true,
    maxChainedDots: 2,
  }),
  metaParenthetical: Object.freeze({
    enabled: true,
    minCjkChars: 24,
    minAsciiChars: 72,
  }),
});

const RULES_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'extendsBuiltin',
  'bannedTerms',
  'bannedRegexes',
  'allowlist',
  'scanGlobs',
  'ignoreGlobs',
  'structuralRules',
]);

const REGEX_ENTRY_KEYS = new Set(['id', 'pattern', 'flags', 'message']);
const ALLOWLIST_OBJ_KEYS = new Set(['fileGlob', 'term']);
const STRUCTURAL_KEYS = new Set(['chainedMiddleDots', 'metaParenthetical']);
const CHAINED_DOTS_KEYS = new Set(['enabled', 'maxChainedDots']);
const META_PAREN_KEYS = new Set(['enabled', 'minCjkChars', 'minAsciiChars']);

const REPORT_TOP_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'ok',
  'projectSlug',
  'rulesSource',
  'extendsBuiltin',
  'filesScanned',
  'findingsCount',
  'findings',
  'createdAt',
]);

const FINDING_KEYS = new Set([
  'file',
  'line',
  'ruleId',
  'category',
  'severity',
  'matched',
  'snippet',
]);

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const RULE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const ALLOWED_REGEX_FLAGS = new Set(['i', 'u', 'm']);
const ALLOWED_CATEGORIES = new Set(['term-zh', 'term-en', 'term-custom', 'regex', 'structural']);
const ALLOWED_SEVERITIES = new Set(['error']);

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

const MAX_QUANTIFIERS_PER_REGEX = 6;
const MAX_UNBOUNDED_QUANTIFIERS = 2;
const MAX_BOUNDED_QUANTIFIER_MAX = 64;
const MAX_BOUNDED_QUANTIFIER_SPAN = 16;

const DISJOINT_SHORTHAND_PAIRS = new Set([
  '\\s|\\w',
  '\\w|\\s',
  '\\s|\\d',
  '\\d|\\s',
]);

function readBracedQuantifier(pattern, idx) {
  if (pattern[idx] !== '{') return null;
  let j = idx + 1;
  let minStr = '';
  while (j < pattern.length && pattern[j] >= '0' && pattern[j] <= '9') {
    minStr += pattern[j];
    j += 1;
  }
  if (!minStr) return null;
  const minVal = Number.parseInt(minStr, 10);
  let maxVal = minVal;
  let unbounded = false;
  if (j < pattern.length && pattern[j] === ',') {
    j += 1;
    let maxStr = '';
    while (j < pattern.length && pattern[j] >= '0' && pattern[j] <= '9') {
      maxStr += pattern[j];
      j += 1;
    }
    if (maxStr === '') {
      maxVal = Infinity;
      unbounded = true;
    } else {
      maxVal = Number.parseInt(maxStr, 10);
    }
  }
  if (j >= pattern.length || pattern[j] !== '}') return null;
  if (!unbounded) {
    if (maxVal < minVal) {
      return { invalid: 'Quantifier range max must be >= min' };
    }
    if (maxVal > MAX_BOUNDED_QUANTIFIER_MAX) {
      return { invalid: `Quantifier repetition bound must be <= ${MAX_BOUNDED_QUANTIFIER_MAX}` };
    }
  }
  const highSpan = !unbounded && maxVal - minVal > MAX_BOUNDED_QUANTIFIER_SPAN;
  return { endIdx: j, minVal, maxVal, unbounded, highSpan, repeats: maxVal > 1 || unbounded };
}

function readQuantifierAt(pattern, idx) {
  if (idx >= pattern.length) return null;
  const ch = pattern[idx];
  if (ch === '+' || ch === '*') {
    return { endIdx: idx, maxVal: Infinity, unbounded: true, repeats: true, ch };
  }
  if (ch === '?') {
    return { endIdx: idx, maxVal: 1, unbounded: false, repeats: false, ch };
  }
  if (ch === '{') {
    return readBracedQuantifier(pattern, idx);
  }
  return null;
}

/**
 * Reject regex patterns susceptible to catastrophic backtracking (ReDoS).
 * Enforces max length (256), max total quantifiers (6), bans backreferences,
 * lookarounds, repeating groups with inner quantifiers/alternation/wildcards,
 * multiple unbounded dot wildcards, and overlapping adjacent repeating atoms.
 */
export function isSafeRegexPattern(pattern, flags = '') {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    return { ok: false, reason: 'Regex pattern must be a non-empty string' };
  }
  if (pattern.length > MAX_CUSTOM_REGEX_LENGTH) {
    return { ok: false, reason: `Regex pattern exceeds max length ${MAX_CUSTOM_REGEX_LENGTH}` };
  }
  if (typeof flags !== 'string') {
    return { ok: false, reason: 'Regex flags must be a string' };
  }
  for (const ch of flags) {
    if (!ALLOWED_REGEX_FLAGS.has(ch)) {
      return { ok: false, reason: `Disallowed regex flag "${ch}" (allowed: i, u, m)` };
    }
  }
  if (new Set(flags).size !== flags.length) {
    return { ok: false, reason: 'Duplicate regex flags are not allowed' };
  }

  // Track group stack with inner structural properties + previous atom for adjacency checks
  const groupStack = [{ hasQuantifier: false, hasAlternation: false, hasWildcard: false, prevAtom: null }];
  let totalQuantifiers = 0;
  let totalUnbounded = 0;
  let unboundedDotCount = 0;
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i];
    const top = groupStack[groupStack.length - 1];

    if (ch === '|') {
      top.hasAlternation = true;
      top.prevAtom = null;
      i += 1;
      continue;
    }

    if (ch === '^' || ch === '$') {
      top.prevAtom = null;
      i += 1;
      continue;
    }

    if (ch === '(') {
      if (pattern[i + 1] === '?') {
        if (pattern[i + 2] !== ':') {
          return { ok: false, reason: 'Lookarounds and named assertions are not allowed in custom regexes' };
        }
        i += 3;
      } else {
        i += 1;
      }
      groupStack.push({ hasQuantifier: false, hasAlternation: false, hasWildcard: false, prevAtom: null });
      continue;
    }

    let atom = null;
    if (ch === ')') {
      if (groupStack.length <= 1) {
        return { ok: false, reason: 'Unbalanced closing parenthesis' };
      }
      const closed = groupStack.pop();
      atom = {
        kind: 'group',
        raw: '()',
        hasQuantifier: closed.hasQuantifier,
        hasAlternation: closed.hasAlternation,
        hasWildcard: closed.hasWildcard,
      };
      i += 1;
    } else if (ch === '\\') {
      if (i + 1 >= pattern.length) {
        return { ok: false, reason: 'Trailing backslash in regex pattern' };
      }
      const next = pattern[i + 1];
      if (next >= '1' && next <= '9') {
        return { ok: false, reason: 'Backreferences are not allowed in custom regexes' };
      }
      if (next === 'k' && pattern[i + 2] === '<') {
        return { ok: false, reason: 'Named backreferences are not allowed in custom regexes' };
      }
      if (next === 'b' || next === 'B') {
        groupStack[groupStack.length - 1].prevAtom = null;
        i += 2;
        continue;
      }
      const isShorthand = /[dDsSwW]/.test(next);
      atom = { kind: isShorthand ? 'shorthand' : 'literal', raw: `\\${next}` };
      i += 2;
    } else if (ch === '[') {
      let j = i + 1;
      let closedClass = false;
      while (j < pattern.length) {
        if (pattern[j] === '\\') {
          j += 2;
          continue;
        }
        if (pattern[j] === ']') {
          closedClass = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (!closedClass) {
        return { ok: false, reason: 'Unclosed character class' };
      }
      atom = { kind: 'class', raw: pattern.slice(i, j) };
      i = j;
    } else if (ch === '.') {
      atom = { kind: 'dot', raw: '.' };
      groupStack[groupStack.length - 1].hasWildcard = true;
      i += 1;
    } else if (ch === '+' || ch === '*' || ch === '?') {
      return { ok: false, reason: 'Dangling or adjacent quantifier is forbidden (ReDoS guard)' };
    } else {
      atom = { kind: 'literal', raw: ch };
      i += 1;
    }

    // Consume optional quantifier on this atom (and optional lazy `?`)
    const q = readQuantifierAt(pattern, i);
    if (q?.invalid) {
      return { ok: false, reason: q.invalid };
    }
    let repeats = false;
    let unbounded = false;
    if (q) {
      totalQuantifiers += 1;
      if (totalQuantifiers > MAX_QUANTIFIERS_PER_REGEX) {
        return { ok: false, reason: `Regex exceeds max quantifier count (${MAX_QUANTIFIERS_PER_REGEX})` };
      }
      repeats = q.repeats;
      unbounded = q.unbounded;
      if (q.unbounded || q.highSpan) {
        totalUnbounded += 1;
        if (totalUnbounded > MAX_UNBOUNDED_QUANTIFIERS) {
          return {
            ok: false,
            reason: `Regex exceeds max unbounded/high-span quantifier count (${MAX_UNBOUNDED_QUANTIFIERS}) (ReDoS guard)`,
          };
        }
      }
      i = q.endIdx + 1;
      // Reject chained/possessive/duplicate quantifiers except a single lazy `?`
      if (pattern[i] === '?') {
        i += 1;
      }
      if (readQuantifierAt(pattern, i)) {
        return { ok: false, reason: 'Adjacent quantifiers are forbidden (ReDoS guard)' };
      }
      if (atom.kind === 'dot' && unbounded) {
        unboundedDotCount += 1;
        if (unboundedDotCount > 1) {
          return { ok: false, reason: 'Multiple unbounded dot wildcards are forbidden (ReDoS guard)' };
        }
      }
    }

    const parent = groupStack[groupStack.length - 1];
    if (atom.kind === 'group') {
      if (repeats && (atom.hasQuantifier || atom.hasAlternation || atom.hasWildcard)) {
        return { ok: false, reason: 'Repeating group with inner quantifier, alternation, or wildcard is forbidden (ReDoS guard)' };
      }
      if (atom.hasQuantifier) parent.hasQuantifier = true;
      if (atom.hasWildcard) parent.hasWildcard = true;
    }

    if (q) {
      parent.hasQuantifier = true;
    }

    // Check unseparated adjacent repeating atoms (e.g. a+a+, \w+\w+, \s+\s+, [a-z]+[a-z]+, .*.*)
    if (repeats && parent.prevAtom && parent.prevAtom.repeats) {
      const prev = parent.prevAtom;
      const pairKey = `${prev.raw}|${atom.raw}`;
      const isSafeDisjoint =
        prev.kind === 'shorthand' &&
        atom.kind === 'shorthand' &&
        DISJOINT_SHORTHAND_PAIRS.has(pairKey);
      if (!isSafeDisjoint) {
        const bothDisjointLiterals =
          prev.kind === 'literal' &&
          atom.kind === 'literal' &&
          prev.raw.toLowerCase() !== atom.raw.toLowerCase();
        if (!bothDisjointLiterals) {
          return { ok: false, reason: 'Adjacent overlapping repeating quantifiers are forbidden (ReDoS guard)' };
        }
      }
    }

    parent.prevAtom = { kind: atom.kind, raw: atom.raw, repeats };
  }

  if (groupStack.length > 1) {
    return { ok: false, reason: 'Unbalanced opening parenthesis' };
  }

  try {
    // eslint-disable-next-line no-new
    new RegExp(pattern, flags);
  } catch (err) {
    return { ok: false, reason: `Invalid regex syntax: ${err.message}` };
  }

  return { ok: true };
}

function isSafeGlobPattern(glob) {
  if (!isNonEmptyString(glob) || glob.length > 256) return false;
  if (glob.includes('\0') || glob.includes('\\')) return false;
  if (glob.startsWith('/') || /^[A-Za-z]:/.test(glob)) return false;
  return glob.split('/').every((seg) => seg !== '..' && seg !== '');
}

export function validateDeAiRules(data) {
  const c = createErrorCollector();
  if (!checkNoPollution(data, c)) return c.result();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected object');
    return c.result();
  }

  checkUnknownKeys(data, RULES_TOP_KEYS, '', c);
  checkVersionHeader(data, DE_AI_RULES_SCHEMA_URI, c);

  if (data.extendsBuiltin !== undefined && typeof data.extendsBuiltin !== 'boolean') {
    c.add('/extendsBuiltin', 'Expected boolean');
  }

  if (data.bannedTerms !== undefined) {
    if (!Array.isArray(data.bannedTerms)) {
      c.add('/bannedTerms', 'Expected array of non-empty strings');
    } else if (data.bannedTerms.length > 500) {
      c.add('/bannedTerms', 'Must contain at most 500 terms');
    } else {
      data.bannedTerms.forEach((term, idx) => {
        if (!isNonEmptyString(term) || term.length > 128) {
          c.add(joinPointer('/bannedTerms', idx), 'Expected non-empty string (<= 128 chars)');
        }
      });
    }
  }

  if (data.bannedRegexes !== undefined) {
    if (!Array.isArray(data.bannedRegexes)) {
      c.add('/bannedRegexes', 'Expected array of regex pattern strings or objects');
    } else if (data.bannedRegexes.length > 100) {
      c.add('/bannedRegexes', 'Must contain at most 100 regex rules');
    } else {
      data.bannedRegexes.forEach((entry, idx) => {
        const ptr = joinPointer('/bannedRegexes', idx);
        if (typeof entry === 'string') {
          const check = isSafeRegexPattern(entry, '');
          if (!check.ok) c.add(ptr, check.reason);
        } else if (isPlainObject(entry)) {
          checkUnknownKeys(entry, REGEX_ENTRY_KEYS, ptr, c);
          if (entry.id !== undefined && (typeof entry.id !== 'string' || !RULE_ID_RE.test(entry.id))) {
            c.add(joinPointer(ptr, 'id'), 'Invalid rule id');
          }
          const flags = entry.flags ?? '';
          const check = isSafeRegexPattern(entry.pattern, flags);
          if (!check.ok) c.add(joinPointer(ptr, 'pattern'), check.reason);
          if (entry.message !== undefined && typeof entry.message !== 'string') {
            c.add(joinPointer(ptr, 'message'), 'Expected string');
          }
        } else {
          c.add(ptr, 'Expected regex string or { id?, pattern, flags?, message? } object');
        }
      });
    }
  }

  if (data.allowlist !== undefined) {
    if (!Array.isArray(data.allowlist)) {
      c.add('/allowlist', 'Expected array');
    } else if (data.allowlist.length > 500) {
      c.add('/allowlist', 'Must contain at most 500 entries');
    } else {
      data.allowlist.forEach((entry, idx) => {
        const ptr = joinPointer('/allowlist', idx);
        if (typeof entry === 'string') {
          if (!isNonEmptyString(entry) || entry.length > 512) {
            c.add(ptr, 'Expected non-empty string (<= 512 chars)');
          }
        } else if (isPlainObject(entry)) {
          checkUnknownKeys(entry, ALLOWLIST_OBJ_KEYS, ptr, c);
          if (!isSafeGlobPattern(entry.fileGlob)) {
            c.add(joinPointer(ptr, 'fileGlob'), 'Expected safe relative glob');
          }
          if (!isNonEmptyString(entry.term) || entry.term.length > 256) {
            c.add(joinPointer(ptr, 'term'), 'Expected non-empty string (<= 256 chars)');
          }
        } else {
          c.add(ptr, 'Expected string or { fileGlob, term } object');
        }
      });
    }
  }

  for (const field of ['scanGlobs', 'ignoreGlobs']) {
    if (data[field] !== undefined) {
      if (!Array.isArray(data[field])) {
        c.add(`/${field}`, 'Expected array of safe relative globs');
      } else if (data[field].length > 64) {
        c.add(`/${field}`, 'Must contain at most 64 globs');
      } else {
        data[field].forEach((g, idx) => {
          if (!isSafeGlobPattern(g)) {
            c.add(joinPointer(`/${field}`, idx), 'Expected safe relative glob without ".." or absolute prefix');
          }
        });
      }
    }
  }

  if (data.structuralRules !== undefined) {
    if (!isPlainObject(data.structuralRules)) {
      c.add('/structuralRules', 'Expected object');
    } else {
      checkUnknownKeys(data.structuralRules, STRUCTURAL_KEYS, '/structuralRules', c);
      if (data.structuralRules.chainedMiddleDots !== undefined) {
        const dots = data.structuralRules.chainedMiddleDots;
        const dPtr = '/structuralRules/chainedMiddleDots';
        if (!isPlainObject(dots)) {
          c.add(dPtr, 'Expected object');
        } else {
          checkUnknownKeys(dots, CHAINED_DOTS_KEYS, dPtr, c);
          if (dots.enabled !== undefined && typeof dots.enabled !== 'boolean') {
            c.add(`${dPtr}/enabled`, 'Expected boolean');
          }
          if (dots.maxChainedDots !== undefined) {
            checkNumberRange(dots.maxChainedDots, `${dPtr}/maxChainedDots`, c, {
              min: 1,
              max: 20,
              integer: true,
            });
          }
        }
      }
      if (data.structuralRules.metaParenthetical !== undefined) {
        const mp = data.structuralRules.metaParenthetical;
        const mPtr = '/structuralRules/metaParenthetical';
        if (!isPlainObject(mp)) {
          c.add(mPtr, 'Expected object');
        } else {
          checkUnknownKeys(mp, META_PAREN_KEYS, mPtr, c);
          if (mp.enabled !== undefined && typeof mp.enabled !== 'boolean') {
            c.add(`${mPtr}/enabled`, 'Expected boolean');
          }
          if (mp.minCjkChars !== undefined) {
            checkNumberRange(mp.minCjkChars, `${mPtr}/minCjkChars`, c, {
              min: 6,
              max: 200,
              integer: true,
            });
          }
          if (mp.minAsciiChars !== undefined) {
            checkNumberRange(mp.minAsciiChars, `${mPtr}/minAsciiChars`, c, {
              min: 16,
              max: 500,
              integer: true,
            });
          }
        }
      }
    }
  }

  return c.result();
}

export function validateDeAiReport(data) {
  const c = createErrorCollector();
  if (!checkNoPollution(data, c)) return c.result();
  if (!isPlainObject(data)) {
    c.add('/', 'Expected object');
    return c.result();
  }

  checkUnknownKeys(data, REPORT_TOP_KEYS, '', c);
  checkVersionHeader(data, DE_AI_REPORT_SCHEMA_URI, c);

  if (typeof data.ok !== 'boolean') {
    c.add('/ok', 'Expected boolean');
  }
  if (!isNonEmptyString(data.projectSlug) || data.projectSlug.length > 128) {
    c.add('/projectSlug', 'Required non-empty string (<= 128 chars)');
  }
  if (typeof data.rulesSource !== 'string' || containsHostPath(data.rulesSource)) {
    c.add('/rulesSource', 'Expected relative rulesSource string with zero host paths');
  }
  if (typeof data.extendsBuiltin !== 'boolean') {
    c.add('/extendsBuiltin', 'Expected boolean');
  }
  checkNumberRange(data.filesScanned, '/filesScanned', c, { min: 0, max: 1_000_000, integer: true });
  const countOk = checkNumberRange(data.findingsCount, '/findingsCount', c, {
    min: 0,
    max: 1_000_000,
    integer: true,
  });

  if (data.createdAt !== undefined && (typeof data.createdAt !== 'string' || !ISO_DATE_RE.test(data.createdAt))) {
    c.add('/createdAt', 'Expected ISO-8601 UTC timestamp');
  }

  if (!Array.isArray(data.findings)) {
    c.add('/findings', 'Required array');
  } else {
    if (countOk && data.findingsCount !== data.findings.length) {
      c.add('/findingsCount', `Must equal findings.length (${data.findings.length})`);
    }
    if (data.ok === true && data.findings.length > 0) {
      c.add('/ok', 'ok cannot be true when findings is non-empty');
    }
    if (data.ok === false && data.findings.length === 0) {
      c.add('/ok', 'ok cannot be false when findings is empty');
    }
    data.findings.forEach((f, idx) => {
      const ptr = joinPointer('/findings', idx);
      if (!isPlainObject(f)) {
        c.add(ptr, 'Expected object');
        return;
      }
      checkUnknownKeys(f, FINDING_KEYS, ptr, c);
      if (!isSafeRelativePath(f.file) || containsHostPath(f.file)) {
        c.add(joinPointer(ptr, 'file'), 'Expected safe relative POSIX path with zero host paths');
      }
      checkNumberRange(f.line, joinPointer(ptr, 'line'), c, { min: 1, max: 10_000_000, integer: true });
      if (typeof f.ruleId !== 'string' || !RULE_ID_RE.test(f.ruleId)) {
        c.add(joinPointer(ptr, 'ruleId'), 'Invalid ruleId');
      }
      if (!ALLOWED_CATEGORIES.has(f.category)) {
        c.add(joinPointer(ptr, 'category'), `Expected one of: ${[...ALLOWED_CATEGORIES].join(', ')}`);
      }
      if (!ALLOWED_SEVERITIES.has(f.severity)) {
        c.add(joinPointer(ptr, 'severity'), 'Expected "error"');
      }
      if (typeof f.matched !== 'string' || f.matched.length === 0) {
        c.add(joinPointer(ptr, 'matched'), 'Required non-empty string');
      }
      if (typeof f.snippet !== 'string' || containsHostPath(f.snippet)) {
        c.add(joinPointer(ptr, 'snippet'), 'Required string without host paths');
      }
    });
  }

  return c.result();
}
