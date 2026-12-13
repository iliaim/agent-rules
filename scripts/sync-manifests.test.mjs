import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { syncManifests } from './sync-manifests.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('repository manifests are synchronized with root plugin.json', () => {
  const result = syncManifests(REPO_ROOT, { check: true });
  assert.equal(result.exitCode, 0, `Manifest drift in: ${result.drifted.join(', ')}`);
  assert.deepEqual(result.drifted, []);
});

test('syncManifests detects drift on --check and repairs it on sync while preserving skills-ii entry', (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'sync-manifests-test-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));

  cpSync(join(REPO_ROOT, 'plugin.json'), join(tempRoot, 'plugin.json'));
  for (const rel of [
    '.claude-plugin/plugin.json',
    '.claude-plugin/marketplace.json',
    '.codex-plugin/plugin.json',
    '.agents/plugins/marketplace.json',
  ]) {
    mkdirSync(dirname(join(tempRoot, rel)), { recursive: true });
    cpSync(join(REPO_ROOT, rel), join(tempRoot, rel));
  }

  const claudePluginPath = join(tempRoot, '.claude-plugin/plugin.json');
  const driftedPlugin = JSON.parse(readFileSync(claudePluginPath, 'utf8'));
  driftedPlugin.version = '0.0.1';
  writeFileSync(claudePluginPath, `${JSON.stringify(driftedPlugin, null, 2)}\n`, 'utf8');

  const checkBefore = syncManifests(tempRoot, { check: true });
  assert.equal(checkBefore.exitCode, 1);
  assert.deepEqual(checkBefore.drifted, ['.claude-plugin/plugin.json']);

  const fixed = syncManifests(tempRoot, { check: false });
  assert.equal(fixed.exitCode, 0);
  assert.deepEqual(fixed.drifted, ['.claude-plugin/plugin.json']);

  const checkAfter = syncManifests(tempRoot, { check: true });
  assert.equal(checkAfter.exitCode, 0);
  assert.deepEqual(checkAfter.drifted, []);

  const marketplace = JSON.parse(readFileSync(join(tempRoot, '.claude-plugin/marketplace.json'), 'utf8'));
  assert.deepEqual(
    marketplace.plugins.map((p) => p.name),
    ['core-workflow', 'skills-ii'],
  );
  assert.deepEqual(marketplace.plugins[1].source, { source: 'github', repo: 'iliaim/skills_ii' });
});
