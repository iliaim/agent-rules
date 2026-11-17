import test from 'node:test';
import coreFixtures from './issue-test-support.mjs';

const support = { ...coreFixtures };
const { assert, fs } = support;
test('SKILL.md plus references word count is reported against the 2026-11-11 baseline', (t) => {
  const root = new URL('../', import.meta.url);
  const files = ['SKILL.md', ...fs.readdirSync(new URL('references/', root)).filter((f) => f.endsWith('.md')).map((f) => `references/${f}`)];
  const words = files.reduce((total, f) => total + fs.readFileSync(new URL(f, root), 'utf8').split(/\s+/).filter(Boolean).length, 0);
  assert.match(fs.readFileSync(new URL('SKILL.md', root), 'utf8'), /^## Improving this skill$/m, 'SKILL.md keeps its "Improving this skill" section');
  t.diagnostic(words <= 10110
    ? `skill text is ${words} words (baseline 10110)`
    : `skill text grew to ${words} words (baseline 10110); fix: cut as much as you add`);
  assert.ok(Number.isInteger(words) && words > 0);
});
