// Automated wake fixers keep claims short via TRACK_WORK_WAKE_CLAIM_LEASE_MINUTES unless overridden
// by --lease-ttl or capped lower by a repository label lease policy.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateClaimAvailability, wakeClaimLease } from './lease.mjs';

const ISSUE = fileURLToPath(new URL('./issue.mjs', import.meta.url));
const REPO = 'acme/widgets';
const NOW = Date.parse('2026-12-09T06:00:00Z');

test('wakeClaimLease reads 1 to 1440 minutes and nothing else', () => {
  const env = (value) => ({ TRACK_WORK_WAKE_CLAIM_LEASE_MINUTES: value });
  assert.deepEqual(wakeClaimLease(env('30')), { ttlMinutes: 30, escalateMinutes: 20 });
  assert.deepEqual(wakeClaimLease(env('1')), { ttlMinutes: 1, escalateMinutes: null });
  assert.deepEqual(wakeClaimLease(env('1440')), { ttlMinutes: 1440, escalateMinutes: 960 });
  for (const bad of ['', '0', '-5', '1441', '12x', '30\n', '99999', ' 30']) assert.equal(wakeClaimLease(env(bad)), null, JSON.stringify(bad));
  assert.equal(wakeClaimLease({}), null);
});

function claimBody(env, { comments = [], flags = [], labels = ['priority:P1', 'bot-alert'] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wake-lease-'));
  try {
    mkdirSync(join(dir, '.github'), { recursive: true });
    writeFileSync(join(dir, '.github', 'track-work.json'), JSON.stringify({
      claimLeasePolicy: {
        labels: {
          'priority:P0': { ttlMinutes: 30, escalateMinutes: 20 },
        },
        default: { ttlMinutes: 720, escalateMinutes: 480 },
      },
    }));
    const init = spawnSync('git', ['init', '-q'], { cwd: dir });
    assert.equal(init.status, 0);
    const remote = spawnSync('git', ['remote', 'add', 'origin', `https://github.com/${REPO}.git`], { cwd: dir });
    assert.equal(remote.status, 0);

    const gh = join(dir, 'gh.sh');
    writeFileSync(join(dir, 'issue.json'), JSON.stringify({
      number: 7, state: 'open', title: 'x', body: '', labels: labels.map((name) => ({ name })), assignees: [],
      user: { login: 'x' }, created_at: '2026-12-09T05:00:00Z', updated_at: '2026-12-09T05:00:00Z',
      author_association: 'OWNER', html_url: `https://github.com/${REPO}/issues/7`,
    }));
    writeFileSync(join(dir, 'comments.json'), JSON.stringify(comments));
    writeFileSync(gh, `#!/bin/sh\ncase "$*" in\n  *"/dependencies/blocked_by"*) echo "[]";;\n  *"/comments"*) cat "${dir}/comments.json";;\n  *"/issues/7") cat "${dir}/issue.json";;\n  *) echo "[]";;\nesac\n`);
    chmodSync(gh, 0o755);
    const result = spawnSync(process.execPath, [ISSUE, 'claim', '7', '--as', 'unowned-x-7', '--repo', REPO, '--dry-run', ...flags], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, TRACK_WORK_GH: gh, ...env },
      encoding: 'utf8',
    });
    return { status: result.status, out: result.stdout + result.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('issue.mjs claim gives a wake claim the wake lease; an explicit --lease-ttl still wins; without the variable the label policy applies', () => {
  const wake = claimBody({ TRACK_WORK_WAKE_CLAIM_LEASE_MINUTES: '30' });
  assert.equal(wake.status, 0, wake.out);
  assert.match(wake.out, /Claim lease: ttl=30m escalate=20m/);
  const explicit = claimBody({ TRACK_WORK_WAKE_CLAIM_LEASE_MINUTES: '30' }, { flags: ['--lease-ttl', '240', '--lease-escalate', '120'] });
  assert.match(explicit.out, /Claim lease: ttl=240m escalate=120m/);
  const plain = claimBody({});
  assert.match(plain.out, /Claim lease: ttl=720m/);
  assert.doesNotMatch(plain.out, /ttl=30m/);
  const invalid = claimBody({ TRACK_WORK_WAKE_CLAIM_LEASE_MINUTES: '5000' });
  assert.doesNotMatch(invalid.out, /ttl=5000m/);
});

test('the wake lease never lengthens a shorter label-policy lease', () => {
  const p0 = claimBody({ TRACK_WORK_WAKE_CLAIM_LEASE_MINUTES: '720' }, { labels: ['priority:P0', 'bot-alert'] });
  assert.match(p0.out, /Claim lease: ttl=30m/);
});

test('an expired legacy claim of the same display name is replaced, not reported as already yours', () => {
  const identity = 'unowned-codex-cli-7';
  const old = (at) => ({
    id: 1, user: { login: 'maintainer' }, author_association: 'OWNER', created_at: at, updated_at: at,
    body: `Log · claimed: ${identity}\nClaim token: 11111111-1111-4111-8111-111111111111\nClaim rule: first-holds\nClaim lease: ttl=30m escalate=20m`,
  });
  const expired = evaluateClaimAvailability({ identity, owner: null, comments: [old('2026-12-09T04:00:00Z')], nowMs: NOW });
  assert.notEqual(expired.status, 'already-owned');
  assert.equal(expired.claimable, true);
  const live = evaluateClaimAvailability({ identity, owner: null, comments: [old('2026-12-09T05:50:00Z')], nowMs: NOW });
  assert.equal(live.status, 'already-owned', "an unexpired legacy claim of the same name is still the caller's");
});
