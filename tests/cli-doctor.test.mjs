import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const BIN = path.resolve('bin/pilot2d.mjs');

function runCli(args) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
}

test('CLI exit codes: 0 pass, 1 validation fail, 2 usage error', () => {
  // doctor --json -> 0
  const doc = runCli(['doctor', '--json']);
  assert.equal(doc.status, 0);
  const docJson = JSON.parse(doc.stdout);
  assert.equal(docJson.ok, true);
  assert.equal(docJson.tools.node.meetsRequirement, true);

  // setup dry-run -> 0 (does not modify host)
  const sm = runCli(['setup', 'matting', '--dry-run', '--json']);
  assert.equal(sm.status, 0);
  assert.equal(JSON.parse(sm.stdout).executed, false);

  const sg = runCli(['setup', 'godot', '--dry-run', '--json']);
  assert.equal(sg.status, 0);
  assert.equal(JSON.parse(sg.stdout).executed, false);

  // validate valid example -> 0
  const ok = runCli(['validate', 'art-bible', 'examples/stylized-noir-demo/art-bible.json', '--json']);
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).ok, true);

  // validate mismatched schema -> 1
  const fail = runCli(['validate', 'gate', 'examples/stylized-noir-demo/art-bible.json', '--json']);
  assert.equal(fail.status, 1);
  const failJson = JSON.parse(fail.stdout);
  assert.equal(failJson.ok, false);
  assert.ok(failJson.errors.length > 0);

  // unknown command -> 2
  const bad = runCli(['nonexistent-cmd']);
  assert.equal(bad.status, 2);

  // missing flag -> 2
  const missingFlag = runCli(['asset', 'prep', 'foo.png', '--json']);
  assert.equal(missingFlag.status, 2);
});
