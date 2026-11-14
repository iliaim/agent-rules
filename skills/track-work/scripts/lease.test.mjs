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

test('claimFieldsFromBody: reads Provider/Host/Session/Orchestrator lines, omits absent ones, ignores other text', async () => {
  const { claimFieldsFromBody, activeClaimStatus } = await import('./lease.mjs');
  assert.deepEqual(claimFieldsFromBody('Log · claimed: w\nClaim token: t'), {});
  assert.deepEqual(
    claimFieldsFromBody('Log · claimed: w\nClaim token: t\nClaim provider: codex\nClaim host: mini\nClaim session: s-1\nClaim orchestrator: lead'),
    { provider: 'codex', host: 'mini', session: 's-1', orchestrator: 'lead' },
  );
  assert.deepEqual(claimFieldsFromBody('Claim host: mini'), { host: 'mini' });
  assert.deepEqual(claimFieldsFromBody('Claim host:   \nClaim provider: x'), { provider: 'x' });
  const lease = activeClaimStatus([{ id: 1, created_at: '2026-09-25T10:00:00Z', body: 'Log · claimed: w\nClaim token: t\nClaim host: mini' }]);
  assert.deepEqual(lease.fields, { host: 'mini' });
});

test('claim fields are informational: they never change who owns a claim', async () => {
  const { activeClaimStatus, isOwnClaim } = await import('./lease.mjs');
  const mk = (extra) => activeClaimStatus([{ id: 1, created_at: '2026-09-25T10:00:00Z', body: `Log · claimed: worker-a\nClaim token: t${extra}` }]);
  const plain = mk('');
  const withFields = mk('\nClaim provider: codex\nClaim host: mini\nClaim session: s\nClaim orchestrator: lead');
  assert.equal(isOwnClaim(plain, 'worker-a', null), true);
  assert.equal(isOwnClaim(withFields, 'worker-a', null), true);
  assert.equal(isOwnClaim(withFields, 'worker-b', null), false);
  assert.equal(isOwnClaim(plain, 'worker-b', null), false);
  const owner = { version: 1, provider: 'codex', nativeId: 'n', host: 'mini', cwd: '/w' };
  assert.equal(isOwnClaim(withFields, 'worker-a', owner), false);
});

test('the first unreleased claim holds: a claim written while another is active never becomes active', () => {
  const first = { body: 'Log · claimed: worker-a · widgets\nClaim token: token-a', created_at: '2026-09-25T10:00:00Z', id: 1 };
  const later = { body: 'Log · claimed: worker-b · widgets\nClaim token: token-b', created_at: '2026-09-25T10:00:00Z', id: 2 };
  const status = activeClaimStatus([later, first]);
  assert.equal(status.identity, 'worker-a · widgets', 'same second: the lower comment id is first');
  assert.equal(status.token, 'token-a');
  assert.equal(status.latest, first);

  // The same identity writing again changes nothing either: the first token stays the one a handoff must name.
  const again = { body: 'Log · claimed: worker-a · widgets\nClaim token: token-a2', created_at: '2026-09-25T10:05:00Z', id: 3 };
  assert.equal(activeClaimStatus([first, again]).token, 'token-a');

  // The ignored claim is not revived by the holder's handoff, and a claim written after the handoff holds.
  const handoff = { body: 'Log · handoff: stopped; next: none; uncommitted: none\nClaim token: token-a\nClaim identity: worker-a · widgets', created_at: '2026-09-25T10:10:00Z', id: 4 };
  assert.equal(activeClaimStatus([first, later, handoff]), null);
  const after = { body: 'Log · claimed: worker-b · widgets\nClaim token: token-b2', created_at: '2026-09-25T10:11:00Z', id: 5 };
  assert.equal(activeClaimStatus([first, later, handoff, after]).token, 'token-b2');

  // Activity and a handoff carrying the ignored claim's token neither renew nor release the holder.
  const foreignHandoff = { body: 'Log · handoff: stopped; next: none; uncommitted: none\nClaim token: token-b\nClaim identity: worker-b · widgets', created_at: '2026-09-25T10:20:00Z', id: 6 };
  assert.equal(activeClaimStatus([first, later, foreignHandoff]).token, 'token-a');
});

test('a takeover written by a helper from before fightcardai#17685 still replaces the claim it took over', () => {
  const comments = [
    { body: 'Log · claimed: worker-a · widgets\nClaim token: token-a', created_at: '2026-09-20T10:00:00Z', id: 1 },
    { body: 'Log · claimed: worker-b · widgets (took over a claim quiet since 2026-09-20T10:00:00.000Z)\nClaim token: token-b', created_at: '2026-09-25T10:00:00Z', id: 2 },
  ];
  const status = activeClaimStatus(comments);
  assert.equal(status.identity, 'worker-b · widgets');
  assert.equal(status.token, 'token-b');
  const idleForm = { body: 'Log · claimed: worker-c · widgets (took over a claim quiet since 2026-09-25T10:00:00.000Z; idle 6h+, previously claimed by worker-b · widgets)\nClaim token: token-c', created_at: '2026-09-25T17:00:00Z', id: 3 };
  assert.equal(activeClaimStatus([...comments, idleForm]).token, 'token-c');
});
