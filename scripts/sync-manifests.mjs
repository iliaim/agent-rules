#!/usr/bin/env node
// Synchronize shared plugin metadata from root plugin.json across provider manifests.

import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHARED_CORE_FIELDS = [
  'name',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
];
const SHARED_CLAUDE_FIELDS = [...SHARED_CORE_FIELDS, 'keywords'];

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function readJson(filePath) {
  let stats;
  try {
    stats = statSync(filePath);
  } catch {
    throw new Error(`Missing manifest file: ${filePath}`);
  }
  if (!stats.isFile()) {
    throw new Error(`Missing manifest file: ${filePath}`);
  }
  const data = JSON.parse(readFileSync(filePath, 'utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`Manifest must be a JSON object: ${filePath}`);
  }
  return data;
}

function serializeJson(data) {
  return `${JSON.stringify(data, null, 2)}\n`;
}

function syncClaudePlugin(root, target) {
  const updated = deepClone(target);
  for (const key of SHARED_CLAUDE_FIELDS) {
    if (key in root) {
      updated[key] = deepClone(root[key]);
    }
  }
  return updated;
}

function syncClaudeMarketplace(root, target) {
  const updated = deepClone(target);
  updated.name = deepClone(root.name);
  if ('author' in root) {
    updated.owner = deepClone(root.author);
  }
  if (!Array.isArray(updated.plugins) || updated.plugins.length === 0 || !updated.plugins[0] || typeof updated.plugins[0] !== 'object') {
    throw new Error('.claude-plugin/marketplace.json must contain a non-empty plugins[0] object');
  }
  const entry = updated.plugins[0];
  for (const key of SHARED_CLAUDE_FIELDS) {
    if (key in root) {
      entry[key] = deepClone(root[key]);
    }
  }
  return updated;
}

function syncCodexPlugin(root, target) {
  const updated = deepClone(target);
  for (const key of SHARED_CORE_FIELDS) {
    if (key in root) {
      updated[key] = deepClone(root[key]);
    }
  }
  const openaiExt = root.extensions?.['com.openai'];
  if (openaiExt && typeof openaiExt === 'object') {
    if ('interface' in openaiExt) {
      updated.interface = deepClone(openaiExt.interface);
    }
  }
  return updated;
}

function syncUniversalMarketplace(root, target) {
  const updated = deepClone(target);
  updated.name = deepClone(root.name);
  const displayName = root.extensions?.['com.openai']?.interface?.displayName;
  if (typeof displayName === 'string') {
    if (!updated.interface || typeof updated.interface !== 'object') {
      updated.interface = {};
    }
    updated.interface.displayName = displayName;
  }
  if (!Array.isArray(updated.plugins) || updated.plugins.length === 0 || !updated.plugins[0] || typeof updated.plugins[0] !== 'object') {
    throw new Error('.agents/plugins/marketplace.json must contain a non-empty plugins[0] object');
  }
  const entry = updated.plugins[0];
  for (const key of ['name', 'version', 'description']) {
    if (key in root) {
      entry[key] = deepClone(root[key]);
    }
  }
  return updated;
}

export const TARGET_SYNCERS = [
  ['.claude-plugin/plugin.json', syncClaudePlugin],
  ['.claude-plugin/marketplace.json', syncClaudeMarketplace],
  ['.codex-plugin/plugin.json', syncCodexPlugin],
  ['.agents/plugins/marketplace.json', syncUniversalMarketplace],
];

export function syncManifests(repoRoot, { check = false } = {}) {
  const rootPath = join(repoRoot, 'plugin.json');
  const rootData = readJson(rootPath);
  const drifted = [];

  for (const [relPath, syncer] of TARGET_SYNCERS) {
    const targetPath = join(repoRoot, relPath);
    const beforeText = readFileSync(targetPath, 'utf8');
    const targetData = readJson(targetPath);
    const syncedData = syncer(rootData, targetData);
    const afterText = serializeJson(syncedData);

    if (beforeText !== afterText) {
      drifted.push(relPath);
      if (!check) {
        writeFileSync(targetPath, afterText, 'utf8');
      }
    }
  }

  return {
    exitCode: check && drifted.length > 0 ? 1 : 0,
    drifted,
  };
}

function parseArgs(argv) {
  let check = false;
  let repoRoot = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      check = true;
    } else if (arg === '--repo-root') {
      repoRoot = argv[i + 1];
      if (!repoRoot) {
        throw new Error('--repo-root requires a path argument');
      }
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/sync-manifests.mjs [--check] [--repo-root <path>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { check, repoRoot };
}

function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    return 1;
  }
  const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const repoRoot = parsed.repoRoot ? resolve(parsed.repoRoot) : defaultRoot;

  let result;
  try {
    result = syncManifests(repoRoot, { check: parsed.check });
  } catch (err) {
    console.error(`Error: ${err.message}`);
    return 1;
  }

  const total = TARGET_SYNCERS.length + 1;
  if (parsed.check) {
    if (result.exitCode !== 0) {
      console.error(`Manifest drift detected in ${result.drifted.length} file(s): ${result.drifted.join(', ')}`);
      return 1;
    }
    console.log(`All ${total} manifests are in sync with plugin.json.`);
    return 0;
  }

  if (result.drifted.length > 0) {
    console.log(`Synchronized ${result.drifted.length} manifest(s): ${result.drifted.join(', ')}`);
  } else {
    console.log(`All ${total} manifests already in sync with plugin.json.`);
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
