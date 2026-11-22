import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('the Mac updater rejects damaged releases and can recover without moving a usable link', { skip: process.platform !== 'darwin' }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'track-work-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const upstream = join(root, 'upstream');
  const state = join(root, 'state');
  const link = join(root, 'track-work');
  const script = join(state, 'update.sh');
  const source = readFileSync(new URL('./track-work-update.sh', import.meta.url), 'utf8');
  const localScript = source.replace('https://github.com/iliaim/agent-rules.git', `file://${upstream}`);
  assert.notEqual(source, localScript);
  const run = (command, args) => spawnSync(command, args, { encoding: 'utf8' });
  const git = (...args) => {
    const result = run('/usr/bin/git', ['-C', upstream, ...args]);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = (message) => {
    git('add', 'skills/track-work');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', message);
  };
  const update = () => run('/bin/bash', [script, link]);

  mkdirSync(upstream);
  git('init', '--quiet', '--initial-branch=main');
  const skill = join(upstream, 'skills/track-work');
  mkdirSync(join(skill, 'scripts'), { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '# Fixture skill\n');
  const helper = "import './runtime.mjs';\n";
  writeFileSync(join(skill, 'scripts/issue.mjs'), helper);
  writeFileSync(join(skill, 'scripts/runtime.mjs'), '// fixture\n');
  commit('Publish complete fixture');
  mkdirSync(state);
  writeFileSync(script, localScript);
  symlinkSync(skill, link);
  const initial = update();
  assert.equal(initial.status, 0, initial.stderr);
  const first = readlinkSync(link);
  assert.notEqual(first, skill);

  unlinkSync(join(skill, 'scripts/issue.mjs'));
  commit('Remove the required helper');
  const invalidCandidate = update();
  assert.notEqual(invalidCandidate.status, 0);
  assert.match(invalidCandidate.stderr, /scripts\/issue\.mjs is missing/);
  assert.equal(readlinkSync(link), first);
  assert.equal(readFileSync(join(link, 'scripts/issue.mjs'), 'utf8'), helper);

  writeFileSync(join(skill, 'scripts/issue.mjs'), helper);
  writeFileSync(join(skill, 'scripts/runtime.mjs'), '// restored\n');
  commit('Restore the helper');
  const tree = git('rev-parse', 'HEAD:skills/track-work');
  const brokenCache = join(state, 'releases', tree);
  mkdirSync(join(brokenCache, 'scripts'), { recursive: true });
  writeFileSync(join(brokenCache, 'SKILL.md'), '# Fixture skill\n');
  writeFileSync(join(brokenCache, 'scripts/issue.mjs'), helper);
  const invalidCache = update();
  assert.notEqual(invalidCache.status, 0);
  assert.match(invalidCache.stderr, /D\s+scripts\/runtime\.mjs/);
  assert.equal(readlinkSync(link), first);

  renameSync(brokenCache, join(root, 'saved-incomplete-release'));
  const recovered = update();
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(readlinkSync(link), brokenCache);
  assert.equal(readFileSync(join(link, 'scripts/runtime.mjs'), 'utf8'), '// restored\n');

  unlinkSync(join(link, 'scripts/issue.mjs'));
  const damagedActive = update();
  assert.notEqual(damagedActive.status, 0);
  assert.match(damagedActive.stderr, /scripts\/issue\.mjs is missing/);
  assert.equal(readlinkSync(link), brokenCache);
});
