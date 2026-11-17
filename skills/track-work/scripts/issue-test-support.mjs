// Shared test harness for issue.mjs command suites.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { run, EXIT_CODES, parseDeliveryOwner } from './issue.mjs';
import { activeClaimStatus } from './lease.mjs';
import { runProcess, resolveGhBin } from './issue-runtime.mjs';
import { readNextState, normalizeLogContent } from './issue-log.mjs';
import { uncheckedTaskItems } from './issue-content.mjs';

const REPO = 'acme/widgets';

const ORG_REPO = 'fightcard-org/widgets';

const MSG_SHAPE = /^issue\.mjs: .+\. .+\. Fix: .+\.$/m;

const SUITE_TMP_DIR = fs.mkdtempSync(join(os.tmpdir(), 'issue-test-suite-'));

function cleanupSuiteTmp() {
  try {
    fs.rmSync(SUITE_TMP_DIR, { recursive: true, force: true });
  } catch {}
}

test.after(cleanupSuiteTmp);
process.on('exit', cleanupSuiteTmp);

function makeStream() {
  const chunks = [];
  return { write: (s) => chunks.push(s), text: () => chunks.join('') };
}

function makeRepoDir() {
  const dir = fs.mkdtempSync(join(SUITE_TMP_DIR, 'issue-test-repo-'));
  fs.mkdirSync(join(dir, '.git'));
  return dir;
}

function isCmd(args, ...prefix) {
  return prefix.every((p, i) => args[i] === p);
}

// routes: array of [predicate(args) => bool, response | (args,opts) => response]

function routerGh(routes) {
  const calls = [];
  const fn = (args, opts) => {
    calls.push(args);
    if (args.includes('--slurp')) {
      return { status: 2, stdout: '', stderr: 'unknown flag: --slurp' };
    }
    for (const [pred, resp] of routes) {
      if (pred(args)) {
        return typeof resp === 'function' ? resp(args, opts) : resp;
      }
    }
    throw new Error(`No gh route matched: gh ${args.map(String).join(' ')}`);
  };
  fn.calls = calls;
  return fn;
}

function makeDeps({ gh, git, now, repoDir } = {}) {
  const dir = repoDir || makeRepoDir();
  const tmpDir = fs.mkdtempSync(join(SUITE_TMP_DIR, 'issue-test-tmp-'));
  const stdout = makeStream();
  const stderr = makeStream();
  const deps = {
    gh: gh || (() => { throw new Error('gh called with no route configured'); }),
    git: git || (() => ({ status: 1, stdout: '', stderr: 'not a git repo' })),
    fs,
    now: now || (() => new Date('2026-09-25T12:00:00Z')),
    cwd: () => dir,
    stdout,
    stderr,
    tmpdir: () => tmpDir,
    scriptPath: () => '/fake/issue.mjs',
  };
  return { deps, repoDir: dir, tmpDir, stdout, stderr };
}

function okJson(data) {
  const normalize = (value) => {
    if (Array.isArray(value)) return value.map(normalize);
    let normalizedValue = value;
    if (value && typeof value === 'object'
      && Number.isInteger(value.number)
      && typeof value.title === 'string'
      && Array.isArray(value.labels)
      && !Object.prototype.hasOwnProperty.call(value, 'state')) {
      normalizedValue = { state: value.closed_at ? 'closed' : 'open', ...value };
    }
    if (normalizedValue && typeof normalizedValue === 'object' && typeof normalizedValue.events_url === 'string'
      && normalizedValue.events_url.endsWith('/timeline')
      && !Object.prototype.hasOwnProperty.call(normalizedValue, 'timeline_url')) {
      normalizedValue = {
        ...normalizedValue,
        events_url: normalizedValue.events_url.replace(/\/timeline$/, '/events'),
        timeline_url: normalizedValue.events_url,
      };
    }
    if (normalizedValue && typeof normalizedValue === 'object'
      && typeof normalizedValue.title === 'string'
      && Array.isArray(normalizedValue.labels)
      && !Object.prototype.hasOwnProperty.call(normalizedValue, 'number')) {
      const endpoint = normalizedValue.timeline_url || normalizedValue.events_url || '';
      const match = endpoint.match(/\/issues\/(\d+)\/(?:events|timeline)$/);
      if (match) normalizedValue = { ...normalizedValue, number: Number(match[1]) };
    }
    if (normalizedValue && typeof normalizedValue === 'object'
      && Number.isInteger(normalizedValue.number)
      && Array.isArray(normalizedValue.labels)
      && !Object.prototype.hasOwnProperty.call(normalizedValue, 'html_url')) {
      normalizedValue = {
        ...normalizedValue,
        html_url: `https://github.com/${REPO}/issues/${normalizedValue.number}`,
        url: `https://api.github.com/repos/${REPO}/issues/${normalizedValue.number}`,
      };
    }
    if (normalizedValue && typeof normalizedValue === 'object'
      && Number.isInteger(normalizedValue.number)
      && typeof normalizedValue.title === 'string'
      && (normalizedValue.state === 'open' || normalizedValue.state === 'closed')
      && !Object.prototype.hasOwnProperty.call(normalizedValue, 'html_url')) {
      normalizedValue = {
        ...normalizedValue,
        html_url: `https://github.com/${REPO}/issues/${normalizedValue.number}`,
        url: `https://api.github.com/repos/${REPO}/issues/${normalizedValue.number}`,
      };
    }
    if (normalizedValue && typeof normalizedValue === 'object' && Array.isArray(normalizedValue.items)
      && !Object.prototype.hasOwnProperty.call(normalizedValue, 'incomplete_results')) {
      return { incomplete_results: false, total_count: normalizedValue.items.length, ...normalizedValue };
    }
    return normalizedValue;
  };
  const normalized = normalize(data);
  return { status: 0, stdout: JSON.stringify(normalized), stderr: '' };
}

function rawJsonDocuments(documents, { status = 0, stderr = '' } = {}) {
  return { status, stdout: documents.map((document) => JSON.stringify(document)).join(''), stderr };
}

function rawArrayPages(pages, options) {
  return rawJsonDocuments(pages, options);
}

function okPrJson(number, data) {
  return okJson({
    number,
    html_url: `https://github.com/${REPO}/pull/${number}`,
    url: `https://api.github.com/repos/${REPO}/pulls/${number}`,
    ...data,
  });
}

const zeroBacklog = [(a) => isCmd(a, 'api') && a[1].includes('search/issues?q=') && a[1].includes('state%3Aopen'), rawJsonDocuments([{ incomplete_results: false, total_count: 0, items: [] }])];

const emptyComments = [(a) => isCmd(a, 'api') && a[1].includes('/comments'), okJson([])];

function writeFixture(dir, name, content) {
  const p = join(dir, name);
  fs.writeFileSync(p, content);
  return p;
}

export default {
  test, assert, fs, os, join, dirname, basename, fileURLToPath, pathToFileURL, createHash, spawnSync,
  run, runProcess, readNextState, resolveGhBin, EXIT_CODES, activeClaimStatus, parseDeliveryOwner,
  normalizeLogContent, uncheckedTaskItems,
  REPO, ORG_REPO, MSG_SHAPE, SUITE_TMP_DIR, cleanupSuiteTmp, makeStream, makeRepoDir, isCmd, routerGh, makeDeps,
  okJson, rawJsonDocuments, rawArrayPages, okPrJson, zeroBacklog, emptyComments, writeFixture,
};
