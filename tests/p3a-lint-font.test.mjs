import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scaffoldProject } from '../src/init/scaffold.mjs';
import {
  DE_AI_REPORT_SCHEMA_URI,
  DE_AI_RULES_SCHEMA_URI,
  isSafeRegexPattern,
  validateDeAiReport,
  validateDeAiRules,
} from '../src/schema/de-ai.mjs';
import {
  extractGdScriptStrings,
  extractJsonStringsWithLines,
  extractProjectGodotStrings,
  extractTscnStrings,
  lintDeAi,
  matchGlob,
} from '../src/lint/de-ai.mjs';
import {
  FONT_SUBSET_REPORT_SCHEMA_URI,
  validateFontSubsetReport,
} from '../src/schema/font-subset.mjs';
import {
  extractProjectCodepoints,
  inspectOpenTypeMetadata,
  probeFontTools,
  runFontSubset,
} from '../src/asset/font-subset.mjs';
import { validateArtGenSpec } from '../src/schema/art-gen.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI = path.join(REPO_ROOT, 'bin/pilot2d.mjs');

function runCliProc(args, envExtra = {}) {
  const env = { ...process.env, ...envExtra };
  delete env.PILOT2D_ALLOW_LOCAL_GUI;
  return spawnSync(process.execPath, [CLI, ...args], {
    shell: false,
    encoding: 'utf8',
    timeout: 60_000,
    env,
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRel(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

/**
 * Minimal pure-Node synthetic SFNT (TTF) builder for offline license & cmap tests.
 */
function buildSyntheticTtf({
  nameEntries = [], // [{ platformId, encodingId, languageId, nameId, value }]
  format4Codepoints = [],
  format12Ranges = [], // [[start, end], ...]
  format = 'ttf',
} = {}) {
  const tables = [];

  // Build `name` table
  if (nameEntries.length > 0) {
    const strChunks = [];
    let strOffset = 0;
    const records = [];
    for (const entry of nameEntries) {
      const platformId = entry.platformId ?? 3;
      const encodingId = entry.encodingId ?? (platformId === 1 ? 0 : 1);
      const languageId = entry.languageId ?? (platformId === 1 ? 0 : 0x0409);
      let rawStr;
      if (platformId === 0 || platformId === 3) {
        rawStr = Buffer.alloc(entry.value.length * 2);
        for (let i = 0; i < entry.value.length; i += 1) {
          rawStr.writeUInt16BE(entry.value.charCodeAt(i), i * 2);
        }
      } else {
        rawStr = Buffer.from(entry.value, 'latin1');
      }
      records.push({
        platformId,
        encodingId,
        languageId,
        nameId: entry.nameId,
        length: rawStr.length,
        offset: strOffset,
      });
      strChunks.push(rawStr);
      strOffset += rawStr.length;
    }
    const header = Buffer.alloc(6 + records.length * 12);
    header.writeUInt16BE(0, 0);
    header.writeUInt16BE(records.length, 2);
    header.writeUInt16BE(header.length, 4);
    records.forEach((rec, i) => {
      const p = 6 + i * 12;
      header.writeUInt16BE(rec.platformId, p);
      header.writeUInt16BE(rec.encodingId, p + 2);
      header.writeUInt16BE(rec.languageId, p + 4);
      header.writeUInt16BE(rec.nameId, p + 6);
      header.writeUInt16BE(rec.length, p + 8);
      header.writeUInt16BE(rec.offset, p + 10);
    });
    tables.push({ tag: 'name', data: Buffer.concat([header, ...strChunks]) });
  }

  // Build `cmap` table
  const subtables = [];
  if (format4Codepoints.length > 0) {
    const sorted = [...new Set(format4Codepoints.filter((cp) => cp <= 0xffff))].sort((a, b) => a - b);
    const segs = [];
    for (const cp of sorted) {
      if (segs.length === 0 || cp > segs[segs.length - 1][1] + 1) {
        segs.push([cp, cp]);
      } else {
        segs[segs.length - 1][1] = cp;
      }
    }
    segs.push([0xffff, 0xffff]);
    const segCount = segs.length;
    const subLen = 16 + segCount * 8;
    const sub = Buffer.alloc(subLen);
    sub.writeUInt16BE(4, 0);
    sub.writeUInt16BE(subLen, 2);
    sub.writeUInt16BE(0, 4);
    sub.writeUInt16BE(segCount * 2, 6);
    const endOff = 14;
    const startOff = endOff + segCount * 2 + 2;
    const deltaOff = startOff + segCount * 2;
    const rangeOff = deltaOff + segCount * 2;
    segs.forEach(([s, e], i) => {
      sub.writeUInt16BE(e, endOff + i * 2);
      sub.writeUInt16BE(s, startOff + i * 2);
      // Use non-zero delta so glyph id is non-zero
      sub.writeInt16BE(s === 0xffff ? 1 : 0, deltaOff + i * 2);
      sub.writeUInt16BE(0, rangeOff + i * 2);
    });
    subtables.push({ platformId: 3, encodingId: 1, data: sub });
  }
  if (format12Ranges.length > 0) {
    const subLen = 16 + format12Ranges.length * 12;
    const sub = Buffer.alloc(subLen);
    sub.writeUInt16BE(12, 0);
    sub.writeUInt16BE(0, 2);
    sub.writeUInt32BE(subLen, 4);
    sub.writeUInt32BE(0, 8);
    sub.writeUInt32BE(format12Ranges.length, 12);
    let gid = 1;
    format12Ranges.forEach(([s, e], i) => {
      const p = 16 + i * 12;
      sub.writeUInt32BE(s, p);
      sub.writeUInt32BE(e, p + 4);
      sub.writeUInt32BE(gid, p + 8);
      gid += e - s + 1;
    });
    subtables.push({ platformId: 3, encodingId: 10, data: sub });
  }
  if (subtables.length > 0) {
    const cmapHeader = Buffer.alloc(4 + subtables.length * 8);
    cmapHeader.writeUInt16BE(0, 0);
    cmapHeader.writeUInt16BE(subtables.length, 2);
    let off = cmapHeader.length;
    subtables.forEach((st, i) => {
      const p = 4 + i * 8;
      cmapHeader.writeUInt16BE(st.platformId, p);
      cmapHeader.writeUInt16BE(st.encodingId, p + 2);
      cmapHeader.writeUInt32BE(off, p + 4);
      off += st.data.length;
    });
    tables.push({ tag: 'cmap', data: Buffer.concat([cmapHeader, ...subtables.map((s) => s.data)]) });
  }

  tables.sort((a, b) => a.tag.localeCompare(b.tag));
  const dirLen = 12 + tables.length * 16;
  const header = Buffer.alloc(dirLen);
  if (format === 'otf') {
    header.write('OTTO', 0, 'latin1');
  } else {
    header.writeUInt32BE(0x00010000, 0);
  }
  header.writeUInt16BE(tables.length, 4);

  const chunks = [header];
  let cursor = dirLen;
  tables.forEach((t, i) => {
    const pad = (4 - (t.data.length % 4)) % 4;
    const p = 12 + i * 16;
    header.write(t.tag, p, 'latin1');
    header.writeUInt32BE(0, p + 4);
    header.writeUInt32BE(cursor, p + 8);
    header.writeUInt32BE(t.data.length, p + 12);
    chunks.push(t.data);
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    cursor += t.data.length + pad;
  });

  return Buffer.concat(chunks);
}

const OFL_TEXT = `Copyright 2026 Example Foundry

This Font Software is licensed under the SIL Open Font License, Version 1.1.
`;

// ---------------------------------------------------------------------------
// A1: De-AI schema, ReDoS guard, smart extractors, structural rules, CLI
// ---------------------------------------------------------------------------

test('A1: de-ai regex ReDoS guard and schema validators', () => {
  assert.equal(isSafeRegexPattern('todo:\\s+\\w+', 'i').ok, true);
  assert.equal(isSafeRegexPattern('(a+)+').ok, false);
  assert.equal(isSafeRegexPattern('(a*)*').ok, false);
  assert.equal(isSafeRegexPattern('(a|aa)+').ok, false);
  assert.equal(isSafeRegexPattern('.*.*').ok, false);
  assert.equal(isSafeRegexPattern('a'.repeat(257)).ok, false);
  assert.equal(isSafeRegexPattern('(foo)\\1').ok, false);
  assert.equal(isSafeRegexPattern('(?=foo)bar').ok, false);

  const goodRules = {
    $schema: DE_AI_RULES_SCHEMA_URI,
    schemaVersion: 1,
    extendsBuiltin: true,
    bannedTerms: ['forbidden-term'],
    bannedRegexes: [{ id: 'no-todo', pattern: 'TODO\\d+', flags: 'i' }],
    allowlist: ['safe string', { fileGlob: 'data/en/*.json', term: 'core gameplay loop' }],
  };
  assert.equal(validateDeAiRules(goodRules).ok, true);

  const badRules = {
    $schema: DE_AI_RULES_SCHEMA_URI,
    bannedRegexes: ['(a+)+'],
    extra: true,
  };
  assert.equal(validateDeAiRules(badRules).ok, false);

  const goodReport = {
    $schema: DE_AI_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    ok: true,
    projectSlug: 'demo',
    rulesSource: 'builtin',
    extendsBuiltin: true,
    filesScanned: 2,
    findingsCount: 0,
    findings: [],
    createdAt: '2026-12-28T09:00:00Z',
  };
  assert.equal(validateDeAiReport(goodReport).ok, true);

  // Host path and ok/findings mismatch rejected
  assert.equal(
    validateDeAiReport({
      ...goodReport,
      rulesSource: '/Users/dev/rules.json',
    }).ok,
    false,
  );
  assert.equal(
    validateDeAiReport({
      ...goodReport,
      ok: true,
      findingsCount: 1,
      findings: [
        {
          file: 'data/a.json',
          line: 2,
          ruleId: 'builtin-zh-1',
          category: 'term-zh',
          severity: 'error',
          matched: '唯一解',
          snippet: '唯一解',
        },
      ],
    }).ok,
    false,
  );
});

test('A1: smart extractors skip comments & resource paths and track exact line numbers', () => {
  const jsonText = `{
  "a": "hello",
  "b": {
    "c": "hello",
    "d": "唯一解"
  }
}`;
  const jEntries = extractJsonStringsWithLines(jsonText, 'data/x.json');
  assert.deepEqual(jEntries, [
    { text: 'hello', line: 2 },
    { text: 'hello', line: 4 },
    { text: '唯一解', line: 5 },
  ]);

  const gdText = [
    '# 唯一解 never softlocks — pure comment ignored',
    '  # 核心循环 — indented comment ignored',
    'var ok_str := "Clean UI line" # 保底机制 trailing comment ignored',
    'var url := "res://scenes/main.tscn"',
    'var bad_str := "This has # hash inside and unique solution"',
    'var multi := """',
    'Line inside triple quotes with 绝不卡关',
    '"""',
  ].join('\n');
  const gdEntries = extractGdScriptStrings(gdText);
  assert.equal(gdEntries.length, 3);
  assert.equal(gdEntries[0].text, 'Clean UI line');
  assert.equal(gdEntries[0].line, 3);
  assert.equal(gdEntries[1].text, 'This has # hash inside and unique solution');
  assert.equal(gdEntries[1].line, 5);
  assert.match(gdEntries[2].text, /绝不卡关/);
  assert.equal(gdEntries[2].line, 6);

  const tscnText = [
    '[gd_scene load_steps=2 format=3]',
    '; 唯一解 comment skipped',
    '[ext_resource type="Script" path="res://scripts/main.gd" id="1"]',
    '[node name="Label" type="Label"]',
    'text = "Player facing label"',
    'tooltip_text = "A · B · C · D"',
  ].join('\n');
  const tscnEntries = extractTscnStrings(tscnText);
  assert.deepEqual(tscnEntries, [
    { text: 'Player facing label', line: 5 },
    { text: 'A · B · C · D', line: 6 },
  ]);

  const cfgText = [
    '; 唯一解 config comment',
    '[application]',
    'config/name="Sample Game"',
    'run/main_scene="res://scenes/main.tscn"',
  ].join('\n');
  assert.deepEqual(extractProjectGodotStrings(cfgText), [
    { text: 'Sample Game', line: 3 },
  ]);
});

test('A1: lintDeAi catches ZH/EN jargon, structural rules, custom rules, allowlist, and blocks ReDoS & symlink escape', () => {
  const root = makeTempDir('pilot2d-deai-');
  try {
    const proj = path.join(root, 'game');
    fs.mkdirSync(proj, { recursive: true });
    writeRel(proj, 'project.godot', 'config_version=5\n[application]\nconfig/name="Clean Title"\n');
    writeRel(
      proj,
      'data/zh.json',
      JSON.stringify(
        {
          ok: '正常玩家可见文本',
          badTerm: '这里确保唯一解并且绝不卡关',
          okDots: '甲 · 乙 · 丙',
          badDots: '甲 · 乙 · 丙 · 丁',
          badParen: '线索卡（提示：这里的机制说明非常详细，用于确保玩家随时可以查看完整的推理步骤与提示说明）',
        },
        null,
        2,
      ),
    );
    writeRel(
      proj,
      'data/en/ui.json',
      JSON.stringify(
        {
          badEn: 'This puzzle never softlocks thanks to the pity counter.',
          allowedEn: 'Allowed core gameplay loop phrase',
          badLongParen:
            'Button (note: this extended tooltip explanation describes internal mechanics and onboarding instructions for debugging)',
        },
        null,
        2,
      ),
    );
    writeRel(
      proj,
      'scripts/main.gd',
      '# 唯一解 comment must be ignored\nvar a := "ok" # 保底机制 trailing ignored\nvar b := "custom_banned_token"\n',
    );
    writeRel(
      proj,
      'scenes/hud.tscn',
      '[gd_scene format=3]\n[node name="Title" type="Label"]\ntext = "Title · One · Two · Three"\n',
    );
    writeRel(
      proj,
      'pilot2d/de-ai-rules.json',
      JSON.stringify({
        $schema: DE_AI_RULES_SCHEMA_URI,
        schemaVersion: 1,
        extendsBuiltin: true,
        bannedTerms: ['custom_banned_token'],
        bannedRegexes: [{ id: 'no-debug-tag', pattern: '\\[DEBUG_\\d+\\]' }],
        allowlist: [{ fileGlob: 'data/en/*.json', term: 'core gameplay loop' }],
      }),
    );

    const cliRes = runCliProc(['lint', 'de-ai', '--project', proj, '--json']);
    assert.equal(cliRes.status, 1);
    assert.ok(!cliRes.stdout.includes('/Users/'), 'Report must not leak /Users/ paths');
    const report = JSON.parse(cliRes.stdout);
    assert.equal(report.ok, false);
    assert.equal(validateDeAiReport(report).ok, true);

    const matchedSet = new Set(report.findings.map((f) => f.matched));
    assert.ok(matchedSet.has('唯一解'));
    assert.ok(matchedSet.has('绝不卡关'));
    assert.ok(matchedSet.has('never softlocks'));
    assert.ok(matchedSet.has('pity counter'));
    assert.ok(matchedSet.has('custom_banned_token'));
    assert.ok(!matchedSet.has('core gameplay loop'), 'allowlisted EN phrase should not trigger');
    assert.ok(!matchedSet.has('保底机制'), 'GD trailing comment must not trigger');

    const ruleSet = new Set(report.findings.map((f) => f.ruleId));
    assert.ok(ruleSet.has('chained-middle-dots'));
    assert.ok(ruleSet.has('meta-parenthetical'));
    // Ensure `甲 · 乙 · 丙` (2 dots) did NOT trigger
    assert.ok(!report.findings.some((f) => f.snippet.includes('甲 · 乙 · 丙') && !f.snippet.includes('丁')));

    // Validate emitted report via CLI validate command
    const repPath = path.join(root, 'de-ai-report.json');
    fs.writeFileSync(repPath, cliRes.stdout, 'utf8');
    const valRes = runCliProc(['validate', 'de-ai-report', repPath, '--json']);
    assert.equal(valRes.status, 0);

    // ReDoS regex rejected with exit 2 INVALID_REGEX
    const badRulesPath = path.join(root, 'bad-rules.json');
    fs.writeFileSync(
      badRulesPath,
      JSON.stringify({
        $schema: DE_AI_RULES_SCHEMA_URI,
        schemaVersion: 1,
        bannedRegexes: ['(a+)+'],
      }),
    );
    const redosRes = runCliProc(['lint', 'de-ai', '--project', proj, '--rules', badRulesPath, '--json']);
    assert.equal(redosRes.status, 2);
    assert.equal(JSON.parse(redosRes.stdout).error.code, 'INVALID_REGEX');

    // Symlink escape rejected with exit 2 SYMLINK_ESCAPE
    const outside = path.join(root, 'outside.json');
    fs.writeFileSync(outside, '{"x":"secret"}');
    fs.mkdirSync(path.join(proj, 'data/evil'), { recursive: true });
    fs.symlinkSync(outside, path.join(proj, 'data/evil/escape.json'));
    const symRes = runCliProc(['lint', 'de-ai', '--project', proj, '--json']);
    assert.equal(symRes.status, 2);
    assert.equal(JSON.parse(symRes.stdout).error.code, 'SYMLINK_ESCAPE');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// A2: Integration with `pilot2d verify` & `--preflight-only` / `--no-de-ai`
// ---------------------------------------------------------------------------

test('A2: scaffolded godot4-2d passes lint de-ai; verify fails fast on jargon and honors --no-de-ai', () => {
  const root = makeTempDir('pilot2d-vdeai-');
  try {
    const proj = path.join(root, 'proj');
    scaffoldProject({ targetDir: proj, template: 'godot4-2d' });

    // Clean scaffolded project passes de-AI lint with 0 findings
    const clean = runCliProc(['lint', 'de-ai', '--project', proj, '--json']);
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    const cleanJson = JSON.parse(clean.stdout);
    assert.equal(cleanJson.ok, true);
    assert.equal(cleanJson.findingsCount, 0);

    // Inject forbidden design jargon into data/copy.json
    writeRel(proj, 'data/copy.json', JSON.stringify({ tip: '系统保证绝不卡关' }));

    // 1. preflight-only fails fast with exit 1 phase=de-ai (does not even need Godot GUI)
    const pfFail = runCliProc([
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--out', path.join(root, 'out-pf'),
      '--preflight-only',
      '--json',
    ]);
    assert.equal(pfFail.status, 1);
    const pfJson = JSON.parse(pfFail.stdout);
    assert.equal(pfJson.phase, 'de-ai');
    assert.ok(pfJson.deAiFindings.length >= 1);

    // 2. --host --dry-run fails fast with exit 1 phase=de-ai; --no-de-ai bypasses cleanly
    const hostFail = runCliProc([
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--out', path.join(root, 'out-host'),
      '--host', 'test-gpu',
      '--dry-run',
      '--json',
    ]);
    assert.equal(hostFail.status, 1);
    assert.equal(JSON.parse(hostFail.stdout).phase, 'de-ai');

    const hostBypass = runCliProc([
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--out', path.join(root, 'out-host'),
      '--host', 'test-gpu',
      '--dry-run',
      '--no-de-ai',
      '--json',
    ]);
    assert.equal(hostBypass.status, 0);
    assert.equal(JSON.parse(hostBypass.stdout).dryRun, true);

    // 3. --backend linux-vm --dry-run fails fast with exit 1 phase=de-ai; --no-de-ai bypasses cleanly
    const vmFail = runCliProc([
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--out', path.join(root, 'out-vm'),
      '--backend', 'linux-vm',
      '--dry-run',
      '--json',
    ]);
    assert.equal(vmFail.status, 1);
    assert.equal(JSON.parse(vmFail.stdout).phase, 'de-ai');

    const vmBypass = runCliProc([
      'verify',
      '--project', proj,
      '--script', path.join(proj, 'pilot2d/demo-replay.json'),
      '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
      '--out', path.join(root, 'out-vm'),
      '--backend', 'linux-vm',
      '--dry-run',
      '--no-de-ai',
      '--json',
    ]);
    assert.equal(vmBypass.status, 0);
    assert.equal(JSON.parse(vmBypass.stdout).dryRun, true);

    // 4. Local verify with --no-de-ai on macOS hits LOCAL_GUI_BLOCKED_ON_MACOS exit 2 (proves bypass reached guard)
    if (process.platform === 'darwin') {
      const localBypass = runCliProc([
        'verify',
        '--project', proj,
        '--script', path.join(proj, 'pilot2d/demo-replay.json'),
        '--gate', path.join(proj, 'pilot2d/demo-gate.json'),
        '--out', path.join(root, 'out-local'),
        '--no-de-ai',
        '--json',
      ]);
      assert.equal(localBypass.status, 2);
      assert.equal(JSON.parse(localBypass.stdout).error.code, 'LOCAL_GUI_BLOCKED_ON_MACOS');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// A3: Pure-Node OpenType parser, license & proprietary gate, dry-run, doctor
// ---------------------------------------------------------------------------

test('A3: OpenType parser decodes UTF-16BE + MacRoman name tables and format 4 + 12 cmaps', () => {
  const fontBuf = buildSyntheticTtf({
    nameEntries: [
      { platformId: 3, nameId: 0, value: 'Copyright 2026 Test Foundry' },
      { platformId: 3, nameId: 1, value: 'Demo Sans' },
      { platformId: 3, nameId: 8, value: 'Test Foundry' },
      { platformId: 3, nameId: 13, value: 'SIL Open Font License 1.1' },
      { platformId: 3, nameId: 14, value: 'https://openfontlicense.org' },
      { platformId: 1, nameId: 1, value: 'Demo Sans Mac' },
    ],
    format4Codepoints: [0x20, 0x41, 0x42, 0x4e2d, 0x6587],
    format12Ranges: [
      [0x20, 0x7e],
      [0x4e2d, 0x4e2d],
      [0x6587, 0x6587],
      [0x1f600, 0x1f602],
    ],
  });
  const meta = inspectOpenTypeMetadata(fontBuf);
  assert.equal(meta.format, 'ttf');
  assert.equal(meta.family, 'Demo Sans');
  assert.equal(meta.manufacturer, 'Test Foundry');
  assert.equal(meta.copyright, 'Copyright 2026 Test Foundry');
  assert.equal(meta.proprietaryMatch, null);
  assert.ok(meta.licenseDetected);
  assert.equal(meta.hasCodepoint(0x4e2d), true);
  assert.equal(meta.hasCodepoint(0x1f600), true);
  assert.equal(meta.hasCodepoint(0x9f99), false);

  // Also test MacRoman-only proprietary font detection
  const macProp = buildSyntheticTtf({
    nameEntries: [
      { platformId: 1, nameId: 1, value: 'PingFang SC' },
      { platformId: 1, nameId: 0, value: 'Copyright Apple Inc.' },
    ],
    format4Codepoints: [0x20],
  });
  const macMeta = inspectOpenTypeMetadata(macProp);
  assert.equal(macMeta.family, 'PingFang SC');
  assert.ok(macMeta.proprietaryMatch);

  // Adobe + explicit SIL OFL (e.g. Source Han Sans) is allowed!
  const adobeOfl = buildSyntheticTtf({
    nameEntries: [
      { platformId: 3, nameId: 1, value: 'Source Han Sans' },
      { platformId: 3, nameId: 8, value: 'Adobe' },
      { platformId: 3, nameId: 13, value: 'SIL Open Font License 1.1' },
      { platformId: 3, nameId: 14, value: 'http://scripts.sil.org/OFL' },
    ],
    format4Codepoints: [0x20, 0x41],
  });
  assert.equal(inspectOpenTypeMetadata(adobeOfl).proprietaryMatch, null);
});

test('A3: font subset blocks proprietary/unlicensed/missing-OFL/symlink escapes and supports dry-run', () => {
  const root = makeTempDir('pilot2d-font-');
  try {
    const proj = path.join(root, 'game');
    writeRel(proj, 'project.godot', 'config_version=5\n[application]\nconfig/name="Font Test"\n');
    writeRel(proj, 'data/zh.json', JSON.stringify({ title: '你好' }));
    writeRel(proj, 'data/en/sub.json', JSON.stringify({ hello: 'World' }));
    writeRel(proj, 'scripts/ui.gd', '# 龙 comment ignored\nvar s := "猫"\n');
    writeRel(proj, 'scenes/main.tscn', '[gd_scene format=3]\n[node name="L" type="Label"]\ntext = "星"\n');

    const extracted = extractProjectCodepoints({ projectDir: proj, includeAscii: true, extraChars: '★' });
    assert.ok(extracted.codepoints.includes('你'.codePointAt(0)));
    assert.ok(extracted.codepoints.includes('猫'.codePointAt(0)));
    assert.ok(extracted.codepoints.includes('星'.codePointAt(0)));
    assert.ok(extracted.codepoints.includes('★'.codePointAt(0)));
    assert.ok(!extracted.codepoints.includes('龙'.codePointAt(0)), 'GD comment char must not be extracted');

    // 1. Proprietary Microsoft YaHei font -> PROPRIETARY_FONT_BLOCKED (exit 2)
    const propDir = path.join(root, 'prop');
    fs.mkdirSync(propDir);
    const propFont = path.join(propDir, 'FakeYaHei.ttf');
    fs.writeFileSync(
      propFont,
      buildSyntheticTtf({
        nameEntries: [
          { platformId: 3, nameId: 1, value: 'Microsoft YaHei' },
          { platformId: 3, nameId: 0, value: 'Copyright Microsoft Corporation' },
        ],
        format4Codepoints: [0x20],
      }),
    );
    fs.writeFileSync(path.join(propDir, 'OFL.txt'), OFL_TEXT);
    const rProp = runCliProc(['font', 'subset', '--project', proj, '--font', propFont, '--dry-run', '--json']);
    assert.equal(rProp.status, 2);
    assert.equal(JSON.parse(rProp.stdout).error.code, 'PROPRIETARY_FONT_BLOCKED');

    // 2. Unlicensed font (no OFL in name, no OFL.txt) -> UNVERIFIED_FONT_LICENSE (exit 2)
    const unlicDir = path.join(root, 'unlic');
    fs.mkdirSync(unlicDir);
    const unlicFont = path.join(unlicDir, 'Mystery.ttf');
    fs.writeFileSync(
      unlicFont,
      buildSyntheticTtf({
        nameEntries: [{ platformId: 3, nameId: 1, value: 'Mystery Sans' }],
        format4Codepoints: [0x20],
      }),
    );
    const rUnlic = runCliProc(['font', 'subset', '--project', proj, '--font', unlicFont, '--dry-run', '--json']);
    assert.equal(rUnlic.status, 2);
    assert.equal(JSON.parse(rUnlic.stdout).error.code, 'UNVERIFIED_FONT_LICENSE');

    // 3. OFL name table without paired OFL.txt -> LICENSE_MISSING (exit 2)
    const noFileDir = path.join(root, 'nofile');
    fs.mkdirSync(noFileDir);
    const noFileFont = path.join(noFileDir, 'OpenSansLike.ttf');
    fs.writeFileSync(
      noFileFont,
      buildSyntheticTtf({
        nameEntries: [
          { platformId: 3, nameId: 1, value: 'OpenSansLike' },
          { platformId: 3, nameId: 13, value: 'SIL Open Font License 1.1' },
        ],
        format4Codepoints: [0x20, 0x41],
      }),
    );
    const rNoLic = runCliProc(['font', 'subset', '--project', proj, '--font', noFileFont, '--dry-run', '--json']);
    assert.equal(rNoLic.status, 2);
    assert.equal(JSON.parse(rNoLic.stdout).error.code, 'LICENSE_MISSING');

    // 4. Valid OFL font + adjacent OFL.txt -> dry-run passes exit 0, valid report, zero /Users/ paths
    const okDir = path.join(root, 'ofl');
    fs.mkdirSync(okDir);
    const okFont = path.join(okDir, 'TestOFL.ttf');
    const symFont = path.join(okDir, 'TestSymbols.ttf');
    fs.writeFileSync(
      okFont,
      buildSyntheticTtf({
        nameEntries: [
          { platformId: 3, nameId: 1, value: 'TestOFL' },
          { platformId: 3, nameId: 0, value: 'Copyright 2026 Open Foundry' },
          { platformId: 3, nameId: 13, value: 'SIL Open Font License 1.1' },
        ],
        format12Ranges: [
          [0x20, 0x7e],
          ['你'.codePointAt(0), '你'.codePointAt(0)],
          ['好'.codePointAt(0), '好'.codePointAt(0)],
          ['星'.codePointAt(0), '星'.codePointAt(0)],
          ['猫'.codePointAt(0), '猫'.codePointAt(0)],
        ],
      }),
    );
    fs.writeFileSync(
      symFont,
      buildSyntheticTtf({
        nameEntries: [
          { platformId: 3, nameId: 1, value: 'TestSymbols' },
          { platformId: 3, nameId: 13, value: 'SIL Open Font License 1.1' },
        ],
        format12Ranges: [['★'.codePointAt(0), '★'.codePointAt(0)]],
      }),
    );
    fs.writeFileSync(path.join(okDir, 'OFL.txt'), OFL_TEXT);

    const rDry = runCliProc([
      'font', 'subset',
      '--project', proj,
      '--font', okFont,
      '--symbols-font', symFont,
      '--extra-chars', '★',
      '--dry-run',
      '--json',
    ]);
    assert.equal(rDry.status, 0, rDry.stdout + rDry.stderr);
    assert.ok(!rDry.stdout.includes('/Users/'), 'font subset report must not leak /Users/');
    const dryReport = JSON.parse(rDry.stdout);
    assert.equal(dryReport.dryRun, true);
    assert.equal(dryReport.coverage.coveredBySymbols, 1);
    assert.equal(dryReport.coverage.missingCount, 0);
    assert.equal(validateFontSubsetReport(dryReport).ok, true);

    const dryRepPath = path.join(root, 'font-subset-report.json');
    fs.writeFileSync(dryRepPath, rDry.stdout, 'utf8');
    assert.equal(runCliProc(['validate', 'font-subset-report', dryRepPath, '--json']).status, 0);

    // 5. Symlinked --out rejected with exit 2 SYMLINK_ESCAPE
    const realOut = path.join(root, 'real-out');
    fs.mkdirSync(realOut);
    const symOut = path.join(root, 'sym-out');
    fs.symlinkSync(realOut, symOut);
    const rSymOut = runCliProc([
      'font', 'subset',
      '--project', proj,
      '--font', okFont,
      '--out', symOut,
      '--dry-run',
      '--json',
    ]);
    assert.equal(rSymOut.status, 2);
    assert.equal(JSON.parse(rSymOut.stdout).error.code, 'SYMLINK_ESCAPE');

    // 6. Symlink inside --project rejected with exit 2 SYMLINK_ESCAPE
    const secretFile = path.join(root, 'secret.json');
    fs.writeFileSync(secretFile, '{"k":"v"}');
    fs.symlinkSync(secretFile, path.join(proj, 'data/escape.json'));
    assert.throws(
      () => runFontSubset({ projectDir: proj, fontPath: okFont, dryRun: true }),
      (err) => err.exitCode === 2 && err.code === 'SYMLINK_ESCAPE',
    );

    // 7. font setup --dry-run and doctor --json fontTools readiness
    const rSetup = runCliProc(['font', 'setup', '--dry-run', '--json']);
    assert.equal(rSetup.status, 0);
    const setupJson = JSON.parse(rSetup.stdout);
    assert.equal(setupJson.executed, false);
    assert.equal(setupJson.location, '~/.cache/pilot2d/font-venv');
    assert.ok(!rSetup.stdout.includes('/Users/'), 'font setup dry-run must redact home dir');

    const rDoc = runCliProc(['doctor', '--json']);
    assert.equal(rDoc.status, 0);
    const docJson = JSON.parse(rDoc.stdout);
    assert.equal(docJson.tools.fontTools.location, '~/.cache/pilot2d/font-venv');
    assert.equal(typeof docJson.tools.fontTools.pyftsubsetReady, 'boolean');
    assert.equal(typeof probeFontTools().installed, 'boolean');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// A4: Optional live pyftsubset E2E (runs when PILOT2D_TEST_OFL_FONT is provided)
// ---------------------------------------------------------------------------

test('A4: live pyftsubset E2E (runs when PILOT2D_TEST_OFL_FONT is set)', (t) => {
  const fontPath = process.env.PILOT2D_TEST_OFL_FONT;
  const licensePath = process.env.PILOT2D_TEST_OFL_LICENSE;
  if (!fontPath || !fs.existsSync(fontPath)) {
    t.skip('PILOT2D_TEST_OFL_FONT not set (routine offline test suite)');
    return;
  }
  const root = makeTempDir('pilot2d-font-live-');
  try {
    const proj = path.join(root, 'game');
    const outDir = path.join(root, 'out-fonts');
    writeRel(proj, 'project.godot', 'config_version=5\n[application]\nconfig/name="Live Font"\n');
    writeRel(proj, 'data/zh.json', JSON.stringify({ greeting: 'Hello World' }));
    writeRel(proj, 'data/en/scene.json', JSON.stringify({ caption: 'Play Now 123' }));
    writeRel(proj, 'scripts/hud.gd', '# comment skipped\nvar label := "Score: 100%"\n');
    writeRel(proj, 'scenes/ui.tscn', '[gd_scene format=3]\n[node name="B" type="Button"]\ntext = "Start"\n');

    const args = ['font', 'subset', '--project', proj, '--font', fontPath, '--out', outDir];
    if (licensePath) args.push('--license-file', licensePath);
    const res = runCliProc([...args, '--json']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.ok(!res.stdout.includes('/Users/'));
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.coverage.missingCount, 0);
    assert.equal(report.primaryFont.copyrightPreserved, true);
    assert.ok(report.primaryFont.outputBytes < report.primaryFont.inputBytes);
    assert.ok(fs.existsSync(path.join(outDir, 'OFL.txt')));
    assert.ok(fs.existsSync(path.join(outDir, 'font-subset-report.json')));

    // Inject uncovered CJK + supplementary codepoints -> exit 1 with exact missing chars!
    const resMiss = runCliProc([...args, '--extra-chars', '龙\u{10FFFF}', '--json']);
    assert.equal(resMiss.status, 1, resMiss.stdout + resMiss.stderr);
    const missReport = JSON.parse(resMiss.stdout);
    assert.equal(missReport.ok, false);
    assert.ok(missReport.coverage.missingChars.some((m) => m.codepoint === 'U+9F99'));
    assert.ok(missReport.coverage.missingChars.some((m) => m.codepoint === 'U+10FFFF'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// A5: ComfyUI spec templates, starter rulepack, checklist & SOP hygiene
// ---------------------------------------------------------------------------

test('A5: ComfyUI spec templates, starter de-ai-rules.json, CHECKLIST.md, and SOP pass validation & hygiene', () => {
  const specFiles = [
    'templates/specs/portrait-rmbg.json',
    'templates/specs/scene-style-lock.json',
    'templates/specs/inpaint-variant.json',
  ];
  for (const rel of specFiles) {
    const abs = path.join(REPO_ROOT, rel);
    assert.ok(fs.existsSync(abs), `Missing template ${rel}`);
    const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
    assert.equal(validateArtGenSpec(parsed).ok, true, `${rel} failed validateArtGenSpec`);
    const cliVal = runCliProc(['validate', 'art-gen-spec', abs, '--json']);
    assert.equal(cliVal.status, 0, `${rel} failed CLI validate art-gen-spec`);
  }

  const starterRules = path.join(REPO_ROOT, 'templates/godot4-2d/pilot2d/de-ai-rules.json');
  assert.equal(runCliProc(['validate', 'de-ai-rules', starterRules, '--json']).status, 0);

  const checklist = path.join(REPO_ROOT, 'templates/godot4-2d/pilot2d/CHECKLIST.md');
  const sop = path.join(REPO_ROOT, 'docs/2d-industrialization-sop.md');
  assert.ok(fs.existsSync(checklist));
  assert.ok(fs.existsSync(sop));

  const forbidden = [
    /lorem\s+ipsum/i,
    /placeholder[\s_-]?story/i,
    /sample[\s_-]?title/i,
    /\/Users\//,
    /\/home\/[a-z]/i,
  ];
  for (const rel of [...specFiles, 'templates/godot4-2d/pilot2d/de-ai-rules.json', 'templates/godot4-2d/pilot2d/CHECKLIST.md', 'docs/2d-industrialization-sop.md']) {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    for (const re of forbidden) {
      assert.ok(!re.test(text), `Forbidden pattern ${re} leaked in ${rel}`);
    }
  }
});

test('A3/A1: font-subset-report validator rejects invalid host paths and ok mismatch', () => {
  const valid = {
    $schema: FONT_SUBSET_REPORT_SCHEMA_URI,
    schemaVersion: 1,
    ok: true,
    dryRun: false,
    projectSlug: 'demo',
    primaryFont: {
      sourceName: 'Test.ttf',
      outputFile: 'Test_subset.ttf',
      format: 'ttf',
      family: 'Test',
      manufacturer: 'Open Foundry',
      copyright: 'Copyright 2026',
      license: 'SIL Open Font License 1.1',
      licenseUrl: 'https://openfontlicense.org',
      licenseVerified: true,
      licenseSource: 'OFL.txt',
      inputBytes: 100000,
      outputBytes: 12000,
      reductionPct: 88,
      sha256: 'a'.repeat(64),
      subsetCodepoints: 95,
      outputGlyphCodepoints: 95,
      copyrightPreserved: true,
    },
    symbolsFont: null,
    codepoints: {
      includeAscii: true,
      extraCharsCount: 0,
      filesScanned: 4,
      totalUnique: 95,
      bmpCount: 95,
      nonBmpCount: 0,
    },
    coverage: {
      required: 95,
      coveredByPrimary: 95,
      coveredBySymbols: 0,
      coveredTotal: 95,
      missingCount: 0,
      missingChars: [],
    },
    licensesCopied: ['OFL.txt'],
    notes: [],
    errors: [],
    createdAt: '2026-12-28T09:00:00Z',
  };
  assert.equal(validateFontSubsetReport(valid).ok, true);
  assert.equal(validateFontSubsetReport({ ...valid, licensesCopied: ['/Users/x/OFL.txt'] }).ok, false);
  assert.equal(
    validateFontSubsetReport({
      ...valid,
      coverage: { ...valid.coverage, missingCount: 1, missingChars: [{ char: '龙', codepoint: 'U+9F99' }] },
    }).ok,
    false,
  );
});

// ---------------------------------------------------------------------------
// Adversarial regression tests for Checker findings P0-1..P0-4 & P1-1..P1-2
// ---------------------------------------------------------------------------

test('P0-1 regression: isSafeRegexPattern blocks backtracking regexes and CLI exits 2 INVALID_REGEX', () => {
  const unsafePatterns = [
    '(a+)+$',
    '(a|aa)+$',
    '(?:a|ab)+$',
    'a+a+$',
    '.*.*x',
    '[a-z]+[a-z]+$',
    '\\w+\\w+',
    '\\s+\\s+',
    '\\w+a'.repeat(6) + '$',
    '[^x]*a'.repeat(6) + '$',
    '[^x]{0,50}a'.repeat(6) + '$',
    '[^x]{0,65}',
    'a{5,2}',
    '\\d+/\\d+\\s+direct', // 3 unbounded quantifiers > 2
    '(.*)+',
    '(.?)+',
    '(?:foo|bar)*',
    'a+b+c+d+e+f+g+', // > 6 quantifiers
    '(foo)\\k<name>',
    '(?<=foo)bar',
    'a'.repeat(257),
  ];
  const t0 = performance.now();
  for (const pat of unsafePatterns) {
    assert.equal(isSafeRegexPattern(pat).ok, false, `Expected ReDoS guard to reject: ${pat}`);
  }
  assert.ok(performance.now() - t0 < 20, 'isSafeRegexPattern must run in < 20ms');

  // Safe patterns with <= 2 unbounded quantifiers (and bounded ranges <= 64, span <= 16) remain accepted
  assert.equal(isSafeRegexPattern('todo:\\s+\\w+', 'i').ok, true);
  assert.equal(isSafeRegexPattern('\\d{1,4}/\\d{1,4}\\s+direct').ok, true);
  assert.equal(isSafeRegexPattern('\\[DEBUG_\\d+\\]').ok, true);
  assert.equal(isSafeRegexPattern('foo|bar').ok, true);

  // CLI rejects residual backtracking patterns immediately with exit 2 INVALID_REGEX
  const root = makeTempDir('pilot2d-p01-');
  try {
    const proj = path.join(root, 'game');
    writeRel(proj, 'project.godot', 'config_version=5\n[application]\nconfig/name="Safe"\n');
    for (const pat of ['(?:a|ab)+$', '\\w+a'.repeat(6) + '$', '[^x]*a'.repeat(6) + '$', '[^x]{0,50}a'.repeat(6) + '$']) {
      const rulesPath = path.join(root, 'bad-rules.json');
      fs.writeFileSync(
        rulesPath,
        JSON.stringify({
          $schema: DE_AI_RULES_SCHEMA_URI,
          schemaVersion: 1,
          bannedRegexes: [pat],
        }),
      );
      const res = runCliProc(['lint', 'de-ai', '--project', proj, '--rules', rulesPath, '--json']);
      assert.equal(res.status, 2, `Expected exit 2 for ${pat}`);
      assert.equal(JSON.parse(res.stdout).error.code, 'INVALID_REGEX');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P0-2 regression: polynomial matchGlob finishes pathological globs in < 10ms', () => {
  assert.equal(matchGlob('data/**/*.json', 'data/zh.json'), true);
  assert.equal(matchGlob('data/**/*.json', 'data/en/sub/ui.json'), true);
  assert.equal(matchGlob('data/**/*.json', 'scripts/a.gd'), false);
  assert.equal(matchGlob('scripts/?.gd', 'scripts/a.gd'), true);
  assert.equal(matchGlob('scripts/?.gd', 'scripts/ab.gd'), false);
  assert.equal(matchGlob('project.godot', 'project.godot'), true);

  const evilSegGlob = `${'*a'.repeat(16)}b`;
  const evilSegInput = `${'a'.repeat(64)}c`;
  const evilDirGlob = `${'**/'.repeat(16)}x.json`;
  const evilDirInput = `${'d/'.repeat(32)}y.json`;

  const t0 = performance.now();
  assert.equal(matchGlob(evilSegGlob, evilSegInput), false);
  assert.equal(matchGlob(evilDirGlob, evilDirInput), false);
  assert.equal(matchGlob('data/' + evilSegGlob, 'data/' + evilSegInput), false);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 10, `Expected matchGlob < 10ms on pathological globs, got ${elapsedMs.toFixed(2)}ms`);
});

function buildRawCmapFontBuffer(cmapSubtableBuf, platformId = 3, encodingId = 1) {
  const cmapHeader = Buffer.alloc(12);
  cmapHeader.writeUInt16BE(0, 0);
  cmapHeader.writeUInt16BE(1, 2);
  cmapHeader.writeUInt16BE(platformId, 4);
  cmapHeader.writeUInt16BE(encodingId, 6);
  cmapHeader.writeUInt32BE(12, 8);
  const cmapData = Buffer.concat([cmapHeader, cmapSubtableBuf]);

  const header = Buffer.alloc(12 + 16);
  header.writeUInt32BE(0x00010000, 0);
  header.writeUInt16BE(1, 4);
  header.write('cmap', 12, 'latin1');
  header.writeUInt32BE(0, 16);
  header.writeUInt32BE(header.length, 20);
  header.writeUInt32BE(cmapData.length, 24);
  return Buffer.concat([header, cmapData]);
}

test('P0-3 regression: overlapping format 4 cmap CPU DoS fails closed with FONT_MALFORMED in < 20ms', () => {
  // Build a ~40 KB crafted format 4 subtable with 4000 overlapping segments [0x0000..0xFFFE]
  const segCount = 4000;
  const segCountX2 = segCount * 2;
  const subLen = 16 + segCount * 8;
  const sub = Buffer.alloc(subLen);
  sub.writeUInt16BE(4, 0);
  sub.writeUInt16BE(subLen, 2);
  sub.writeUInt16BE(0, 4);
  sub.writeUInt16BE(segCountX2, 6);
  const endOff = 14;
  const startOff = endOff + segCountX2 + 2;
  const deltaOff = startOff + segCountX2;
  const rangeOff = deltaOff + segCountX2;
  for (let i = 0; i < segCount - 1; i += 1) {
    sub.writeUInt16BE(0xfffe, endOff + i * 2);
    sub.writeUInt16BE(0x0000, startOff + i * 2);
    sub.writeInt16BE(1, deltaOff + i * 2);
    sub.writeUInt16BE(0, rangeOff + i * 2);
  }
  sub.writeUInt16BE(0xffff, endOff + (segCount - 1) * 2);
  sub.writeUInt16BE(0xffff, startOff + (segCount - 1) * 2);
  sub.writeInt16BE(1, deltaOff + (segCount - 1) * 2);
  sub.writeUInt16BE(0, rangeOff + (segCount - 1) * 2);

  const fontBuf = buildRawCmapFontBuffer(sub, 3, 1);
  const t0 = performance.now();
  assert.throws(
    () => inspectOpenTypeMetadata(fontBuf),
    (err) => err.exitCode === 2 && err.code === 'FONT_MALFORMED',
  );
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 20, `Expected FONT_MALFORMED in < 20ms, got ${elapsedMs.toFixed(2)}ms`);

  // Also test overlapping format 12 groups fail closed
  const gSub = Buffer.alloc(16 + 2 * 12);
  gSub.writeUInt16BE(12, 0);
  gSub.writeUInt32BE(gSub.length, 4);
  gSub.writeUInt32BE(2, 12);
  gSub.writeUInt32BE(0x0041, 16);
  gSub.writeUInt32BE(0x0050, 20);
  gSub.writeUInt32BE(1, 24);
  gSub.writeUInt32BE(0x0045, 28); // overlaps 0x0041..0x0050
  gSub.writeUInt32BE(0x0060, 32);
  gSub.writeUInt32BE(20, 36);
  assert.throws(
    () => inspectOpenTypeMetadata(buildRawCmapFontBuffer(gSub, 3, 10)),
    (err) => err.exitCode === 2 && err.code === 'FONT_MALFORMED',
  );
});

test('P1-1 regression: truncated format 4 glyphIdArray fails closed FONT_MALFORMED instead of reporting covered glyphs', () => {
  const segCount = 2;
  const segCountX2 = segCount * 2;
  const subLen = 16 + segCount * 8; // NO glyphIdArray bytes after idRangeOffset
  const sub = Buffer.alloc(subLen);
  sub.writeUInt16BE(4, 0);
  sub.writeUInt16BE(subLen, 2);
  sub.writeUInt16BE(0, 4);
  sub.writeUInt16BE(segCountX2, 6);
  const endOff = 14;
  const startOff = endOff + segCountX2 + 2;
  const deltaOff = startOff + segCountX2;
  const rangeOff = deltaOff + segCountX2;
  // Segment 0 covers 0x0041..0x0044 with idRangeOffset pointing past subtable end
  sub.writeUInt16BE(0x0044, endOff);
  sub.writeUInt16BE(0x0041, startOff);
  sub.writeInt16BE(0, deltaOff);
  sub.writeUInt16BE(4, rangeOff); // points past end of idRangeOffset array -> out of bounds
  // Sentinel segment 1
  sub.writeUInt16BE(0xffff, endOff + 2);
  sub.writeUInt16BE(0xffff, startOff + 2);
  sub.writeInt16BE(1, deltaOff + 2);
  sub.writeUInt16BE(0, rangeOff + 2);

  assert.throws(
    () => inspectOpenTypeMetadata(buildRawCmapFontBuffer(sub, 3, 1)),
    (err) => err.exitCode === 2 && err.code === 'FONT_MALFORMED',
  );
});

test('P0-4 regression: license gate blocks negated OFL, secondary-language vendor, and nameID 4/6 proprietary fonts', () => {
  const root = makeTempDir('pilot2d-p04-');
  try {
    const proj = path.join(root, 'game');
    writeRel(proj, 'project.godot', 'config_version=5\n[application]\nconfig/name="LicTest"\n');
    const licFile = path.join(root, 'OFL.txt');
    fs.writeFileSync(licFile, OFL_TEXT);

    // (a) Negated OFL declaration
    const negFont = path.join(root, 'Negated.ttf');
    fs.writeFileSync(
      negFont,
      buildSyntheticTtf({
        nameEntries: [
          { platformId: 3, nameId: 1, value: 'FakeOpen' },
          { platformId: 3, nameId: 13, value: 'This font is NOT licensed under SIL Open Font License.' },
        ],
        format4Codepoints: [0x20, 0x41],
      }),
    );
    const rNeg = runCliProc(['font', 'subset', '--project', proj, '--font', negFont, '--license-file', licFile, '--dry-run', '--json']);
    assert.equal(rNeg.status, 2);
    assert.equal(JSON.parse(rNeg.stdout).error.code, 'UNVERIFIED_FONT_LICENSE');

    // (b) Proprietary vendor hidden in secondary language record (non-0x0409)
    const secLangFont = path.join(root, 'Secondary.ttf');
    fs.writeFileSync(
      secLangFont,
      buildSyntheticTtf({
        nameEntries: [
          { platformId: 3, languageId: 0x0409, nameId: 1, value: 'CleanFamily' },
          { platformId: 3, languageId: 0x0409, nameId: 13, value: 'SIL Open Font License 1.1' },
          { platformId: 3, languageId: 0x0804, nameId: 8, value: 'Founder Type Corp' },
        ],
        format4Codepoints: [0x20, 0x41],
      }),
    );
    const rSec = runCliProc(['font', 'subset', '--project', proj, '--font', secLangFont, '--license-file', licFile, '--dry-run', '--json']);
    assert.equal(rSec.status, 2);
    assert.equal(JSON.parse(rSec.stdout).error.code, 'PROPRIETARY_FONT_BLOCKED');

    // (c) Proprietary font name present ONLY in nameId 4 (Full Name) or nameId 6 (PostScript Name)
    for (const badNameId of [4, 6]) {
      const idFont = path.join(root, `OnlyId${badNameId}.ttf`);
      fs.writeFileSync(
        idFont,
        buildSyntheticTtf({
          nameEntries: [
            { platformId: 3, nameId: 1, value: 'NeutralAlias' },
            { platformId: 3, nameId: badNameId, value: badNameId === 4 ? 'Microsoft YaHei Regular' : 'PingFangSC-Regular' },
            { platformId: 3, nameId: 13, value: 'SIL Open Font License 1.1' },
          ],
          format4Codepoints: [0x20, 0x41],
        }),
      );
      const rId = runCliProc(['font', 'subset', '--project', proj, '--font', idFont, '--license-file', licFile, '--dry-run', '--json']);
      assert.equal(rId.status, 2, `Expected exit 2 for nameID ${badNameId}`);
      assert.equal(JSON.parse(rId.stdout).error.code, 'PROPRIETARY_FONT_BLOCKED');
    }

    // (d) Bare "OFL" substring without explicit license phrase must fail closed
    const bareOflFont = path.join(root, 'BareOfl.ttf');
    fs.writeFileSync(
      bareOflFont,
      buildSyntheticTtf({
        nameEntries: [
          { platformId: 3, nameId: 1, value: 'BareOflTest' },
          { platformId: 3, nameId: 13, value: 'See OFL notes' },
        ],
        format4Codepoints: [0x20, 0x41],
      }),
    );
    assert.equal(inspectOpenTypeMetadata(bareOflFont).licenseDetected, null);

    // (e) Negated license file text fails closed
    const badLic = path.join(root, 'BAD_OFL.txt');
    fs.writeFileSync(badLic, 'This font is NOT under the SIL Open Font License.\n');
    const neutralFont = path.join(root, 'Neutral.ttf');
    fs.writeFileSync(
      neutralFont,
      buildSyntheticTtf({
        nameEntries: [{ platformId: 3, nameId: 1, value: 'NeutralTest' }],
        format4Codepoints: [0x20, 0x41],
      }),
    );
    const rBadLic = runCliProc(['font', 'subset', '--project', proj, '--font', neutralFont, '--license-file', badLic, '--dry-run', '--json']);
    assert.equal(rBadLic.status, 2);
    assert.equal(JSON.parse(rBadLic.stdout).error.code, 'UNVERIFIED_FONT_LICENSE');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-2 regression: GDScript state machine captures chained triple-quoted strings on the same line', () => {
  const gd = [
    '# comment with 唯一解 ignored',
    'var a = """first',
    'end""" + """second 唯一解 龥""" # trailing 保底机制 ignored',
    "var b = '''one''' + '''two 龙'''",
    'var c = "hash # inside string"',
  ].join('\n');

  const extracted = extractGdScriptStrings(gd);
  assert.equal(extracted.length, 5);
  assert.equal(extracted[0].text, 'first\nend');
  assert.equal(extracted[0].line, 2);
  assert.equal(extracted[1].text, 'second 唯一解 龥');
  assert.equal(extracted[1].line, 3);
  assert.equal(extracted[2].text, 'one');
  assert.equal(extracted[2].line, 4);
  assert.equal(extracted[3].text, 'two 龙');
  assert.equal(extracted[3].line, 4);
  assert.equal(extracted[4].text, 'hash # inside string');
  assert.equal(extracted[4].line, 5);

  const root = makeTempDir('pilot2d-p12-');
  try {
    const proj = path.join(root, 'game');
    writeRel(proj, 'project.godot', 'config_version=5\n[application]\nconfig/name="Chain"\n');
    writeRel(proj, 'scripts/chain.gd', gd + '\n');

    const lint = lintDeAi({ projectDir: proj });
    assert.equal(lint.ok, false);
    assert.ok(lint.report.findings.some((f) => f.matched === '唯一解' && f.line === 3));
    assert.ok(!lint.report.findings.some((f) => f.matched === '保底机制'));

    const cps = extractProjectCodepoints({ projectDir: proj, includeAscii: false });
    assert.ok(cps.codepoints.includes('龥'.codePointAt(0)), 'codepoints must include char from second triple-quoted string');
    assert.ok(cps.codepoints.includes('龙'.codePointAt(0)), 'codepoints must include char from second single-triple-quoted string');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P3.1 Dogfooding regression tests (C1 & C2)
// ---------------------------------------------------------------------------

test('C1 regression: genuine SIL OFL / Apache / MIT fonts with Monotype/Adobe foundry pass while proprietary families & negated OFL stay blocked', () => {
  const root = makeTempDir('pilot2d-p31-c1-');
  try {
    const proj = path.join(root, 'game');
    writeRel(proj, 'project.godot', 'config_version=5\n[application]\nconfig/name="C1 Test"\n');
    const licFile = path.join(root, 'OFL.txt');
    fs.writeFileSync(licFile, OFL_TEXT);

    // 1. Noto-style font with Monotype Imaging Inc. + verified SIL OFL 1.1 -> PASS
    const notoSymFont = path.join(root, 'OpenSymbols.ttf');
    fs.writeFileSync(
      notoSymFont,
      buildSyntheticTtf({
        nameEntries: [
          { platformId: 3, nameId: 1, value: 'Open Symbols 2' },
          { platformId: 3, nameId: 4, value: 'Open Symbols 2 Regular' },
          { platformId: 3, nameId: 6, value: 'OpenSymbols2-Regular' },
          { platformId: 3, nameId: 8, value: 'Monotype Imaging Inc.' },
          { platformId: 3, nameId: 13, value: 'SIL Open Font License 1.1' },
          { platformId: 3, nameId: 14, value: 'http://scripts.sil.org/OFL' },
        ],
        format4Codepoints: [0x20, 0x41],
      }),
    );
    const notoMeta = inspectOpenTypeMetadata(notoSymFont);
    assert.equal(notoMeta.proprietaryMatch, null);
    assert.ok(notoMeta.licenseDetected);
    const rNoto = runCliProc(['font', 'subset', '--project', proj, '--font', notoSymFont, '--license-file', licFile, '--dry-run', '--json']);
    assert.equal(rNoto.status, 0, rNoto.stdout + rNoto.stderr);
    assert.equal(JSON.parse(rNoto.stdout).ok, true);

    // 2. Proprietary family & negated license cases -> ALL exit 2 PROPRIETARY_FONT_BLOCKED
    const blockedCases = [
      {
        label: 'Arial + Monotype + SIL OFL',
        file: 'ArialSpoof.ttf',
        nameEntries: [
          { platformId: 3, nameId: 1, value: 'Arial' },
          { platformId: 3, nameId: 8, value: 'Monotype Imaging Inc.' },
          { platformId: 3, nameId: 13, value: 'SIL Open Font License 1.1' },
          { platformId: 3, nameId: 14, value: 'http://scripts.sil.org/OFL' },
        ],
      },
      {
        label: 'Arial without OFL',
        file: 'ArialNoOfl.ttf',
        nameEntries: [
          { platformId: 3, nameId: 1, value: 'Arial' },
          { platformId: 3, nameId: 4, value: 'Arial Regular' },
        ],
      },
      {
        label: 'Monotype without OFL',
        file: 'MonotypeNoOfl.ttf',
        nameEntries: [
          { platformId: 3, nameId: 1, value: 'Commercial Grotesque' },
          { platformId: 3, nameId: 8, value: 'Monotype Imaging Inc.' },
        ],
      },
      {
        label: 'Monotype + negated SIL OFL',
        file: 'MonotypeNegated.ttf',
        nameEntries: [
          { platformId: 3, nameId: 1, value: 'Commercial Sans' },
          { platformId: 3, nameId: 8, value: 'Monotype Imaging Inc.' },
          { platformId: 3, nameId: 13, value: 'This font is NOT licensed under SIL Open Font License.' },
        ],
      },
      {
        label: 'Times New Roman + OFL',
        file: 'TimesSpoof.ttf',
        nameEntries: [
          { platformId: 3, nameId: 4, value: 'Times New Roman Regular' },
          { platformId: 3, nameId: 13, value: 'SIL Open Font License 1.1' },
        ],
      },
      {
        label: 'FZ family prefix in PostScript name + OFL',
        file: 'FzSpoof.ttf',
        nameEntries: [
          { platformId: 3, nameId: 1, value: 'NeutralLabel' },
          { platformId: 3, nameId: 6, value: 'FZShuSong-Z01' },
          { platformId: 3, nameId: 13, value: 'SIL Open Font License 1.1' },
        ],
      },
      {
        label: 'commercial license only claim + OFL',
        file: 'CommercialClaim.ttf',
        nameEntries: [
          { platformId: 3, nameId: 1, value: 'ClaimedOpen' },
          { platformId: 3, nameId: 0, value: 'Commercial license only.' },
          { platformId: 3, nameId: 13, value: 'SIL Open Font License 1.1' },
        ],
      },
    ];

    for (const tc of blockedCases) {
      const f = path.join(root, tc.file);
      fs.writeFileSync(f, buildSyntheticTtf({ nameEntries: tc.nameEntries, format4Codepoints: [0x20, 0x41] }));
      const res = runCliProc(['font', 'subset', '--project', proj, '--font', f, '--license-file', licFile, '--dry-run', '--json']);
      assert.equal(res.status, 2, `Expected exit 2 for ${tc.label}: ${res.stdout}`);
      assert.equal(JSON.parse(res.stdout).error.code, 'PROPRIETARY_FONT_BLOCKED', `Wrong code for ${tc.label}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('C2 regression: chained-middle-dots skips spaceless CJK transliterated names in prose while catching spaced & compact metric chains', () => {
  const root = makeTempDir('pilot2d-p31-c2-');
  try {
    // 1. ~200-char Chinese narrative mentioning 3 spaceless CJK transliterated names -> 0 findings
    const cleanProj = path.join(root, 'clean-game');
    const narrative =
      '清晨的档案馆里，灯火尚未熄灭。阿兰·图灵坐在长桌旁翻阅泛黄的计算草稿，艾达·洛夫莱斯在窗边核对差分机齿轮的标注尺寸，而查尔斯·巴贝奇则将新整理出的穿孔卡片依次装入木匣。' +
      '三人反复比对演算步骤，确认每一组记录都与早年的手写注记严丝合缝。门外的细雨敲打着石阶，室内的钟摆稳稳走过半圈，直到所有手稿重新归位，这段跨越时代的对话才算暂时告一段落。';
    assert.ok(narrative.length >= 160);
    writeRel(cleanProj, 'project.godot', 'config_version=5\n[application]\nconfig/name="Narrative"\n');
    writeRel(cleanProj, 'data/story.json', JSON.stringify({ chapter1: narrative }, null, 2));

    const cleanRes = lintDeAi({ projectDir: cleanProj });
    assert.equal(cleanRes.ok, true, JSON.stringify(cleanRes.report.findings));
    assert.equal(cleanRes.report.findingsCount, 0);

    // 2. Spaced metric dump & compact non-CJK-name badge chain -> BOTH caught as chained-middle-dots
    const badProj = path.join(root, 'bad-game');
    writeRel(badProj, 'project.godot', 'config_version=5\n[application]\nconfig/name="Metrics"\n');
    writeRel(
      badProj,
      'data/hud.json',
      JSON.stringify(
        {
          spacedDump: '指标 3/3 · 首轮 12/12 · 零提示 · 完美',
          compactBadge: '3/3·12/12·0/0·PASS',
          mixedNamesAndMetrics: '阿兰·图灵：指标 3/3 · 首轮 12/12 · 零提示 · 完美',
        },
        null,
        2,
      ),
    );
    const badRes = lintDeAi({ projectDir: badProj });
    assert.equal(badRes.ok, false);
    const dotFindings = badRes.report.findings.filter((f) => f.ruleId === 'chained-middle-dots');
    assert.equal(dotFindings.length, 3, JSON.stringify(badRes.report.findings));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
