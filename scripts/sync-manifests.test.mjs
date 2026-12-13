import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { TARGET_SYNCERS, syncManifests } from './sync-manifests.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const AGENT_PLUGINS_V1_ALLOWED_KEYS = new Set([
  '$schema',
  'name',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'skills',
  'commands',
  'agents',
  'hooks',
  'mcpServers',
  'lspServers',
  'extensions',
]);

function readRepoJson(relPath) {
  return JSON.parse(readFileSync(join(REPO_ROOT, relPath), 'utf8'));
}

test('repository manifests are synchronized with root plugin.json', () => {
  const result = syncManifests(REPO_ROOT, { check: true });
  assert.equal(result.exitCode, 0, `Manifest drift in: ${result.drifted.join(', ')}`);
  assert.deepEqual(result.drifted, []);
});

test('root plugin.json satisfies Agent Plugins v1.0.0 strict schema keys and metadata', () => {
  const root = readRepoJson('plugin.json');
  assert.equal(root.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');

  const unknownKeys = Object.keys(root).filter((key) => !AGENT_PLUGINS_V1_ALLOWED_KEYS.has(key));
  assert.deepEqual(unknownKeys, [], `Unexpected root plugin.json keys: ${unknownKeys.join(', ')}`);

  for (const requiredKey of ['name', 'version', 'description', 'license']) {
    assert.equal(typeof root[requiredKey], 'string', `plugin.json.${requiredKey} must be a string`);
    assert.ok(root[requiredKey].trim().length > 0, `plugin.json.${requiredKey} must be non-empty`);
  }
  assert.equal(root.license, 'MIT');
  assert.match(root.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  assert.equal(typeof root.author?.name, 'string');
  assert.ok(root.author.name.trim().length > 0);
  assert.ok(Array.isArray(root.keywords) && root.keywords.every((k) => typeof k === 'string'));
  assert.equal(root.hooks, undefined, 'core-workflow must declare zero hooks');

  const openaiInterface = root.extensions?.['com.openai']?.interface;
  assert.equal(typeof openaiInterface?.displayName, 'string');
  assert.equal(typeof openaiInterface?.category, 'string');
});

test('all manifest relative targets exist on disk and skills carry SKILL.md + root LICENSE byte parity', () => {
  const claudePlugin = readRepoJson('.claude-plugin/plugin.json');
  const codexPlugin = readRepoJson('.codex-plugin/plugin.json');
  const claudeMarketplace = readRepoJson('.claude-plugin/marketplace.json');
  const universalMarketplace = readRepoJson('.agents/plugins/marketplace.json');

  for (const [label, relTarget] of [
    ['.claude-plugin/plugin.json#skills', claudePlugin.skills],
    ['.codex-plugin/plugin.json#skills', codexPlugin.skills],
  ]) {
    assert.equal(typeof relTarget, 'string', `${label} must be a relative path string`);
    const absTarget = resolve(REPO_ROOT, relTarget);
    assert.ok(existsSync(absTarget) && statSync(absTarget).isDirectory(), `${label} missing directory: ${relTarget}`);
  }

  const claudeLocal = claudeMarketplace.plugins.filter((p) => p.source === './');
  assert.equal(claudeLocal.length, 1, '.claude-plugin/marketplace.json must have exactly one local "./" entry');
  assert.ok(existsSync(resolve(REPO_ROOT, claudeLocal[0].source)));

  const universalLocal = universalMarketplace.plugins.filter((p) => p.source?.path === './');
  assert.equal(universalLocal.length, 1, '.agents/plugins/marketplace.json must have exactly one local "./" entry');
  assert.ok(existsSync(resolve(REPO_ROOT, universalLocal[0].source.path)));
  assert.equal(universalLocal[0].category, readRepoJson('plugin.json').extensions['com.openai'].interface.category);

  const iconPath = join(REPO_ROOT, '.claude-plugin', 'icon.png');
  assert.ok(existsSync(iconPath), 'Missing .claude-plugin/icon.png');
  const iconBytes = readFileSync(iconPath);
  assert.ok(
    iconBytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    '.claude-plugin/icon.png must have a valid PNG signature',
  );
  assert.equal(iconBytes.subarray(12, 16).toString('ascii'), 'IHDR');
  const iconW = iconBytes.readUInt32BE(16);
  const iconH = iconBytes.readUInt32BE(20);
  assert.equal(iconW, iconH, `Plugin icon must be square, got ${iconW}x${iconH}`);
  assert.ok(iconW >= 512 && iconW <= 2048, `Plugin icon size must be 512..2048px, got ${iconW}`);
  assert.ok(iconBytes.length < 2 * 1024 * 1024, `Plugin icon exceeds 2 MB: ${iconBytes.length}`);

  const rootLicense = readFileSync(join(REPO_ROOT, 'LICENSE'));
  const skillDirs = readdirSync(join(REPO_ROOT, 'skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.ok(skillDirs.length > 0, 'skills/ must contain at least one skill directory');

  for (const skillName of skillDirs) {
    const skillMdPath = join(REPO_ROOT, 'skills', skillName, 'SKILL.md');
    const skillLicensePath = join(REPO_ROOT, 'skills', skillName, 'LICENSE');
    assert.ok(existsSync(skillMdPath), `Missing ${skillMdPath}`);
    assert.ok(existsSync(skillLicensePath), `Missing ${skillLicensePath}`);
    const skillMd = readFileSync(skillMdPath, 'utf8');
    assert.match(skillMd, /^---\r?\n[\s\S]*?\r?\nlicense:\s*MIT\r?\n[\s\S]*?---/, `${skillName}/SKILL.md must declare license: MIT`);
    assert.ok(
      readFileSync(skillLicensePath).equals(rootLicense),
      `skills/${skillName}/LICENSE must be byte-identical to root LICENSE`,
    );
  }
});

test('syncManifests detects drift across all synced manifests, locates local entries by source, and syncs category', (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'sync-manifests-test-'));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));

  cpSync(join(REPO_ROOT, 'plugin.json'), join(tempRoot, 'plugin.json'));
  for (const [rel] of TARGET_SYNCERS) {
    mkdirSync(dirname(join(tempRoot, rel)), { recursive: true });
    cpSync(join(REPO_ROOT, rel), join(tempRoot, rel));
  }

  // Drift all 4 target manifests and reorder .claude-plugin/marketplace.json so local "./" is NOT plugins[0].
  const claudePluginPath = join(tempRoot, '.claude-plugin/plugin.json');
  const driftedClaudePlugin = JSON.parse(readFileSync(claudePluginPath, 'utf8'));
  driftedClaudePlugin.version = '0.0.1';
  writeFileSync(claudePluginPath, `${JSON.stringify(driftedClaudePlugin, null, 2)}\n`, 'utf8');

  const claudeMarketPath = join(tempRoot, '.claude-plugin/marketplace.json');
  const driftedClaudeMarket = JSON.parse(readFileSync(claudeMarketPath, 'utf8'));
  driftedClaudeMarket.plugins.reverse();
  const localClaudeEntry = driftedClaudeMarket.plugins.find((p) => p.source === './');
  localClaudeEntry.version = '0.0.1';
  writeFileSync(claudeMarketPath, `${JSON.stringify(driftedClaudeMarket, null, 2)}\n`, 'utf8');

  const codexPluginPath = join(tempRoot, '.codex-plugin/plugin.json');
  const driftedCodexPlugin = JSON.parse(readFileSync(codexPluginPath, 'utf8'));
  driftedCodexPlugin.description = 'stale description';
  writeFileSync(codexPluginPath, `${JSON.stringify(driftedCodexPlugin, null, 2)}\n`, 'utf8');

  const universalMarketPath = join(tempRoot, '.agents/plugins/marketplace.json');
  const driftedUniversalMarket = JSON.parse(readFileSync(universalMarketPath, 'utf8'));
  driftedUniversalMarket.plugins[0].category = 'Stale Category';
  writeFileSync(universalMarketPath, `${JSON.stringify(driftedUniversalMarket, null, 2)}\n`, 'utf8');

  const checkBefore = syncManifests(tempRoot, { check: true });
  assert.equal(checkBefore.exitCode, 1);
  assert.deepEqual(
    checkBefore.drifted,
    TARGET_SYNCERS.map(([rel]) => rel),
  );

  const fixed = syncManifests(tempRoot, { check: false });
  assert.equal(fixed.exitCode, 0);
  assert.deepEqual(
    fixed.drifted,
    TARGET_SYNCERS.map(([rel]) => rel),
  );

  const checkAfter = syncManifests(tempRoot, { check: true });
  assert.equal(checkAfter.exitCode, 0);
  assert.deepEqual(checkAfter.drifted, []);

  const marketplace = JSON.parse(readFileSync(claudeMarketPath, 'utf8'));
  assert.deepEqual(
    marketplace.plugins.map((p) => p.name),
    ['skills-ii', 'core-workflow'],
  );
  assert.deepEqual(marketplace.plugins[0].source, { source: 'github', repo: 'iliaim/skills_ii' });
  assert.equal(marketplace.plugins[1].version, readRepoJson('plugin.json').version);

  const universalAfter = JSON.parse(readFileSync(universalMarketPath, 'utf8'));
  assert.equal(
    universalAfter.plugins[0].category,
    readRepoJson('plugin.json').extensions['com.openai'].interface.category,
  );
});
