import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const prepare = (out) => spawnSync(process.execPath, [join(root, 'scripts/prepare-evals.mjs'), out], { encoding: 'utf8' });
const temp = () => mkdtempSync(join(tmpdir(), 'skill-eval-preparer-'));

test('prepares raw packets without assertions and isolates the unavailable sibling', () => {
  const out = join(temp(), 'run');
  const result = prepare(out);
  assert.equal(result.status, 0, result.stderr);
  const actual = result.stdout.trim();
  const { cases } = JSON.parse(readFileSync(join(root, 'evals/smoke.json')));
  for (const item of cases) {
    const request = readFileSync(join(actual, item.id, 'request.md'), 'utf8');
    assert.ok(request.startsWith(item.request));
    for (const assertion of item.assertions) assert.ok(!request.includes(assertion));
    for (const [name, text] of Object.entries(item.fixtures)) assert.equal(readFileSync(join(actual, item.id, name), 'utf8'), text);
  }
  const isolated = join(actual, 'sibling-unavailable');
  assert.ok(existsSync(join(isolated, 'skills/track-work/SKILL.md')));
  assert.ok(!existsSync(join(isolated, 'skills/ask-smart-questions')));
  assert.ok(!existsSync(join(isolated, 'skills/track-work/evals')));
  assert.ok(!existsSync(join(isolated, 'skills/track-work/scripts/issue.test.mjs')));
  const manifest = JSON.parse(readFileSync(join(actual, 'results.json')));
  assert.equal(manifest.results.length, cases.length);
  assert.ok(manifest.results.every(result => result.grades === null));
});

test('refuses existing output and preserves its contents', () => {
  const out = temp();
  writeFileSync(join(out, 'sentinel'), 'previous evidence');
  assert.notEqual(prepare(out).status, 0);
  assert.equal(readFileSync(join(out, 'sentinel'), 'utf8'), 'previous evidence');
  assert.ok(!existsSync(join(out, 'results.json')));
});

test('refuses checkout outputs, including a symlinked parent', () => {
  const name = 'forbidden-eval-output-' + process.pid;
  assert.notEqual(prepare(join(root, name)).status, 0);
  assert.ok(!existsSync(join(root, name)));
  const link = join(temp(), 'checkout');
  symlinkSync(root, link, 'dir');
  assert.notEqual(prepare(join(link, name)).status, 0);
  assert.ok(!existsSync(join(root, name)));
});
