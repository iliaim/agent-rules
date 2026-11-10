import test from 'node:test';
import assert from 'node:assert/strict';
import { activeClaimStatus } from './lease.mjs';

test('a matching handoff releases the lease regardless of a comment re-check date', () => {
  const token = '11111111-1111-4111-8111-111111111111';
  const identity = 'feature-x · widgets';
  const comments = [
    { body: `Log · claimed: ${identity}\nClaim token: ${token}`, created_at: '2026-09-25T10:00:00Z' },
    {
      body: `Log · handoff: stopped here; next step is review; no uncommitted work; re-check 2026-09-25T11:00:00Z\nClaim token: ${token}\nClaim identity: ${identity}`,
      created_at: '2026-09-25T10:15:00Z',
    },
  ];

  assert.equal(activeClaimStatus(comments), null);
});

test('an old handoff cannot release a replacement claim', () => {
  const token = '22222222-2222-4222-8222-222222222222';
  const identity = 'feature-y · widgets';
  const comments = [
    { body: `Log · claimed: ${identity}\nClaim token: ${token}`, created_at: '2026-09-25T10:00:00Z' },
    {
      body: `Log · handoff: stopped; no uncommitted work\nClaim token: ${token}\nClaim identity: ${identity}`,
      created_at: '2026-09-25T10:05:00Z',
    },
    { body: 'Log · claimed: successor\nClaim token: replacement-token', created_at: '2026-09-25T10:06:00Z' },
    { body: `Log · handoff: late release\nClaim token: ${token}\nClaim identity: ${identity}`, created_at: '2026-09-25T10:07:00Z' },
  ];

  const status = activeClaimStatus(comments);
  assert.ok(status);
  assert.equal(status.identity, 'successor');
  assert.equal(status.token, 'replacement-token');
});

test('owner records: exact tuple matching, legacy and invalid statuses', async () => {
  const { claimOwnerFromBody, isOwnClaim, validClaimOwner } = await import('./lease.mjs');
  const owner = { version: 1, provider: 'codex', nativeId: 'a', host: 'h', cwd: '/r' };
  const valid = claimOwnerFromBody(`Log · claimed: x\nClaim owner: ${JSON.stringify(owner)}`);
  assert.equal(valid.ownerStatus, 'valid');
  assert.equal(claimOwnerFromBody('Log · claimed: x').ownerStatus, 'legacy');
  assert.equal(claimOwnerFromBody('Log · claimed: x\nClaim owner: {bad').ownerStatus, 'invalid');
  assert.equal(claimOwnerFromBody(`Log · claimed: x\nClaim owner: ${JSON.stringify(owner)}\nClaim owner: ${JSON.stringify(owner)}`).ownerStatus, 'invalid');
  assert.equal(validClaimOwner({ provider: 'p', nativeId: 'n', host: 'h', cwd: 'relative' }), false);
  assert.equal(isOwnClaim({ ...valid, identity: 'x' }, 'x', owner), true);
  assert.equal(isOwnClaim({ ...valid, identity: 'x' }, 'x', { ...owner, nativeId: 'b' }), false);
  assert.equal(isOwnClaim({ ...valid, identity: 'x' }, 'x', null), false, 'display name alone never matches an owner record');
  assert.equal(isOwnClaim({ owner: null, ownerStatus: 'legacy', identity: 'x' }, 'x', null), true);
  assert.equal(isOwnClaim({ owner: null, ownerStatus: 'invalid', identity: 'x' }, 'x', owner), false);
});
