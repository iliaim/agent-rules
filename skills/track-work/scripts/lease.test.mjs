import test from 'node:test';
import assert from 'node:assert/strict';
import { activeClaimStatus, DEFAULT_IDLE_LEASE_MS, evaluateLeaseAge } from './lease.mjs';

test('lease age evaluator uses exact millisecond boundaries and fractional stale days', () => {
  const lastActivityAt = Date.parse('2026-10-20T00:00:00Z');
  const beforeIdle = evaluateLeaseAge({ lastActivityAt, nowMs: lastActivityAt + DEFAULT_IDLE_LEASE_MS - 1000, staleDays: 0.25 });
  const atIdle = evaluateLeaseAge({ lastActivityAt, nowMs: lastActivityAt + DEFAULT_IDLE_LEASE_MS, staleDays: 0.25 });
  assert.equal(beforeIdle.idle, false);
  assert.equal(beforeIdle.stale, false);
  assert.equal(atIdle.idle, true);
  assert.equal(atIdle.stale, true);
  assert.equal(evaluateLeaseAge({ lastActivityAt: 'invalid', nowMs: lastActivityAt, staleDays: 1 }).valid, false);
});

test('routine claim metadata keeps missing and invalid claim times explicitly unknown', async () => {
  const { routineClaimMetadata } = await import('./lease.mjs');
  const base = { token: 'synthetic-token', identity: 'worker', fields: { host: 'mini', private: 'omit' } };
  for (const earliest of [{}, { created_at: 'not-a-time' }]) {
    assert.deepEqual(routineClaimMetadata({ ...base, earliest }), {
      identity: 'worker', fields: { host: 'mini' }, claimedAt: null, claimedAtStatus: 'unknown',
    });
  }
});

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

const FIRST_HOLDS = '\nClaim rule: first-holds';

test('a first-holds claim written while another claim is active never becomes active', () => {
  const first = { body: `Log · claimed: worker-a · widgets\nClaim token: token-a${FIRST_HOLDS}`, created_at: '2026-09-25T10:00:00Z', id: 1 };
  const later = { body: `Log · claimed: worker-b · widgets\nClaim token: token-b${FIRST_HOLDS}`, created_at: '2026-09-25T10:00:00Z', id: 2 };
  const status = activeClaimStatus([later, first]);
  assert.equal(status.identity, 'worker-a · widgets', 'same second: the lower comment id is first');
  assert.equal(status.token, 'token-a');
  assert.equal(status.latest, first);

  // Over an older, unmarked claim too, and with a CRLF body.
  const unmarked = { body: 'Log · claimed: worker-old · widgets\nClaim token: token-old', created_at: '2026-09-25T09:00:00Z', id: 0 };
  assert.equal(activeClaimStatus([unmarked, later]).token, 'token-old');
  const crlf = { ...later, body: later.body.replace(/\n/g, '\r\n') };
  assert.equal(activeClaimStatus([first, crlf]).token, 'token-a');

  // The same identity writing again changes nothing either: the first token stays the one a handoff must name.
  const again = { body: `Log · claimed: worker-a · widgets\nClaim token: token-a2${FIRST_HOLDS}`, created_at: '2026-09-25T10:05:00Z', id: 3 };
  assert.equal(activeClaimStatus([first, again]).token, 'token-a');

  // The ignored claim is not revived by the holder's handoff, and a claim written after the handoff holds.
  const handoff = { body: 'Log · handoff: stopped; next: none; uncommitted: none\nClaim token: token-a\nClaim identity: worker-a · widgets', created_at: '2026-09-25T10:10:00Z', id: 4 };
  assert.equal(activeClaimStatus([first, later, handoff]), null);
  const after = { body: `Log · claimed: worker-b · widgets\nClaim token: token-b2${FIRST_HOLDS}`, created_at: '2026-09-25T10:11:00Z', id: 5 };
  assert.equal(activeClaimStatus([first, later, handoff, after]).token, 'token-b2');

  // Activity and a handoff carrying the ignored claim's token neither renew nor release the holder.
  const foreignHandoff = { body: 'Log · handoff: stopped; next: none; uncommitted: none\nClaim token: token-b\nClaim identity: worker-b · widgets', created_at: '2026-09-25T10:20:00Z', id: 6 };
  assert.equal(activeClaimStatus([first, later, foreignHandoff]).token, 'token-a');
});

test('claims written before the first-holds line read as before: a later one replaces the active claim', () => {
  // Older helpers' records rely on this: a release they wrote without a token was superseded by the next claim.
  const comments = [
    { body: 'Log · claimed: worker-a · widgets\nClaim token: token-a', created_at: '2026-10-09T18:59:25Z', id: 1 },
    { body: 'Log · handoff: worker-a · widgets\nHandoff: stopped after review', created_at: '2026-10-09T18:59:33Z', id: 2 },
    { body: 'Log · claimed: worker-b · widgets\nClaim token: token-b', created_at: '2026-10-09T19:53:35Z', id: 3 },
    { body: 'Log · handoff: stopped; next: none; uncommitted: none\nClaim token: token-b\nClaim identity: worker-b · widgets', created_at: '2026-10-09T19:53:44Z', id: 4 },
  ];
  assert.equal(activeClaimStatus(comments.slice(0, 3)).token, 'token-b');
  assert.equal(activeClaimStatus(comments), null);
  // Takeovers written by helpers from before fightcardai#17685 are unmarked and still count.
  const takeover = [
    comments[0],
    { body: 'Log · claimed: worker-c · widgets (took over a claim quiet since 2026-10-09T18:59:25.000Z)\nClaim token: token-c', created_at: '2026-10-15T10:00:00Z', id: 5 },
  ];
  assert.equal(activeClaimStatus(takeover).identity, 'worker-c · widgets');
});


test('ambiguous model metadata preserves the valid owner tuple', async () => {
  const { claimOwnerFromBody } = await import('./lease.mjs');
  const owner = { version: 1, provider: 'codex', nativeId: 'chat', host: 'host', cwd: '/tmp/example' };
  const body = `Log · claimed: example\nClaim owner: ${JSON.stringify(owner)}`;
  const inlineModel = `Log · claimed: example\nClaim owner: ${JSON.stringify({ ...owner, model: 'unknown' })}`;
  assert.deepEqual(claimOwnerFromBody(inlineModel), { owner: null, ownerStatus: 'invalid' });
  assert.deepEqual(claimOwnerFromBody(inlineModel + '\nClaim model: known'), { owner: null, ownerStatus: 'invalid' });
  for (const suffix of ['', '\nClaim model: not a model', '\nClaim model: model-a\nClaim model: model-b']) {
    assert.deepEqual(claimOwnerFromBody(body + suffix), { owner, ownerStatus: 'valid' });
  }
});
