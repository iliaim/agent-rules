import test from 'node:test';
import assert from 'node:assert/strict';
import { activeClaimStatus, claimCustodyMetadata, DEFAULT_IDLE_LEASE_MS, evaluateLeaseAge, evaluateClaimAvailability, claimLeaseFromBody, leaseProjection, mergedPrForClaim } from './lease.mjs';

test('release-only custody survives advisory deadlines and unmarked incoming claims', () => {
  const at = (minute) => new Date(Date.UTC(2026, 11, 5, 12, minute)).toISOString();
  const claimed = {
    body: 'Log · claimed: holder\nClaim token: original\nClaim rule: first-holds\nClaim custody: release-only\nClaim activity: ttl=30m escalate=20m',
    created_at: at(0),
  };
  const challenger = {
    body: 'Log · claimed: challenger\nClaim token: challenger\nClaim takeover: original',
    created_at: at(30),
  };
  const active = activeClaimStatus([claimed, challenger]);
  assert.equal(active.token, 'original');
  assert.equal(leaseProjection(active), null);
  for (const [minute, state] of [[19, 'fresh'], [20, 'stale'], [30, 'overdue']]) {
    const nowMs = Date.parse(at(minute));
    assert.deepEqual(claimCustodyMetadata(active, nowMs), {
      custody: 'release-only',
      activity: { lastActivityAt: at(0), escalateAt: at(20), deadlineAt: at(30), state },
    });
    assert.equal(evaluateClaimAvailability({ identity: 'challenger', comments: [claimed], nowMs }).claimable, false);
  }
  const matchingHandoff = {
    body: 'Log · handoff: stopped\nClaim token: original\nClaim identity: holder',
    created_at: at(31),
  };
  assert.equal(activeClaimStatus([claimed, challenger, matchingHandoff]), null);
  assert.equal(activeClaimStatus([claimed, matchingHandoff, { ...challenger, created_at: at(32) }]).token, 'challenger');
});

test('malformed advisory metadata does not create an expiring protected claim', () => {
  const body = 'Log · claimed: holder\nClaim token: original\nClaim custody: release-only\nClaim activity: malformed\nClaim lease: ttl=1m';
  const active = activeClaimStatus([{ body, created_at: '2026-12-05T12:00:00Z' }]);
  assert.equal(active.releaseOnly, true);
  assert.equal(leaseProjection(active), null);
  assert.equal(claimCustodyMetadata(active).activity.state, 'unknown');
});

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
      lease: null,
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

test('invalid legacy claim timestamps preserve origin/main replay ordering', () => {
  const claim = (id, identity, created_at) => ({
    id, created_at, body: `Log · claimed: ${identity}\nClaim token: ${identity}-token`,
  });
  // With an invalid date the origin comparator falls through to numeric id. The valid claim therefore
  // replays after the invalid one and remains active, even though it appears earlier in the input.
  const validWinner = claim(3, 'valid', '2026-10-20T00:00:00Z');
  const oneInvalid = activeClaimStatus([
    validWinner,
    claim(1, 'invalid', 'not-a-timestamp'),
  ]);
  assert.equal(oneInvalid.identity, 'valid');
  assert.equal(oneInvalid.token, 'valid-token');

  // Mixed valid and invalid unleased claims also follow the old id/input fallback.
  const mixed = activeClaimStatus([
    claim(3, 'valid-last-by-id', '2026-10-20T00:00:00Z'),
    claim(2, 'invalid-middle', 'not-a-timestamp'),
    claim(1, 'invalid-first', 'also-not-a-timestamp'),
  ]);
  assert.equal(mixed.identity, 'valid-last-by-id');
  assert.equal(mixed.token, 'valid-last-by-id-token');
  assert.equal(mixed.lastActivityAt, Date.parse('2026-10-20T00:00:00Z'));
});

test('claim lease lines require one valid line and valid escalation bounds', () => {
  assert.deepEqual(claimLeaseFromBody('Log · claimed: w\nClaim lease: ttl=30m escalate=20m'), { ttlMinutes: 30, escalateMinutes: 20 });
  assert.deepEqual(claimLeaseFromBody('Log · claimed: w\nClaim lease: ttl=30m'), { ttlMinutes: 30, escalateMinutes: null });
  for (const body of [
    'Claim lease: ttl=0m', 'Claim lease: ttl=1441m', 'Claim lease: ttl=30m escalate=30m',
    'Claim lease: ttl=30m nope', 'Claim lease: ttl=30m\nClaim lease: ttl=20m',
  ]) assert.equal(claimLeaseFromBody(body), null, body);
});

test('leased first-holds claim replacement uses inclusive progress-relative boundaries and exact takeover token', () => {
  const original = { id: 1, created_at: '2026-10-20T00:00:00.000Z', body: `Log · claimed: a\nClaim token: a1${FIRST_HOLDS}\nClaim lease: ttl=30m escalate=20m` };
  const claim = (id, mins, extra = '') => ({ id, created_at: new Date(Date.parse(original.created_at) + mins * 60000).toISOString(), body: `Log · claimed: b\nClaim token: b${id}${FIRST_HOLDS}${extra}` });
  assert.equal(activeClaimStatus([original, claim(2, 20, '\nClaim takeover: wrong')]).token, 'a1');
  assert.equal(activeClaimStatus([original, claim(2, 20, '\nClaim takeover: a1')]).token, 'b2');
  assert.equal(activeClaimStatus([original, claim(2, 30)]).token, 'b2');
  const before = { ...claim(2, 30), created_at: new Date(Date.parse(original.created_at) + 30 * 60000 - 1).toISOString() };
  assert.equal(activeClaimStatus([original, before]).token, 'a1');
  assert.equal(activeClaimStatus([original, { ...claim(2, 31), created_at: 'invalid' }]).token, 'a1');
});

test('unleased first-holds claims remain held at every age, and leased activity extends expiry', () => {
  const original = { id: 1, created_at: '2026-10-20T00:00:00Z', body: `Log · claimed: a\nClaim token: a1${FIRST_HOLDS}` };
  const later = { id: 2, created_at: '2030-10-20T00:00:00Z', body: `Log · claimed: b\nClaim token: b2${FIRST_HOLDS}\nClaim lease: ttl=30m` };
  assert.equal(activeClaimStatus([original, later]).token, 'a1');
  const leased = { ...original, body: `${original.body}\nClaim lease: ttl=30m escalate=20m` };
  const progress = { id: 3, created_at: '2026-10-20T00:25:00Z', body: 'Log · renewed: progress\nClaim token: a1\nClaim identity: a' };
  assert.equal(activeClaimStatus([leased, progress]).lastActivityAt, Date.parse(progress.created_at));
  const beforeRenewedExpiry = { ...later, id: 4, created_at: '2026-10-20T00:40:00Z' };
  assert.equal(activeClaimStatus([leased, progress, beforeRenewedExpiry]).token, 'a1');
});

test('availability classifies leased stale and expired states with injected clock', () => {
  const active = { id: 1, created_at: '2026-10-20T00:00:00Z', body: `Log · claimed: a\nClaim token: a1${FIRST_HOLDS}\nClaim lease: ttl=30m escalate=20m` };
  const staleNow = Date.parse(active.created_at) + 20 * 60000;
  const stale = evaluateClaimAvailability({ identity: 'b', comments: [active], nowMs: staleNow });
  assert.deepEqual([stale.claimable, stale.status, stale.takeoverEligible], [false, 'lease-stale', true]);
  const expired = evaluateClaimAvailability({ identity: 'b', comments: [active], nowMs: staleNow + 10 * 60000 });
  assert.deepEqual([expired.claimable, expired.status], [true, 'lease-expired']);
  assert.deepEqual(leaseProjection(stale.active, staleNow), {
    ttlMinutes: 30, escalateMinutes: 20, lastProgressAt: new Date(active.created_at).toISOString(),
    escalateAt: new Date(staleNow).toISOString(), expiresAt: new Date(staleNow + 10 * 60000).toISOString(), state: 'stale',
  });
});

test('two ordered takeovers leave only the first confirmation active', () => {
  const original = { id: 1, created_at: '2026-10-20T00:00:00Z', body: 'Log · claimed: a\nClaim token: a1\nClaim rule: first-holds\nClaim lease: ttl=30m escalate=20m' };
  const takeover = (id, identity, token) => ({ id, created_at: '2026-10-20T00:20:00Z', body: `Log · claimed: ${identity}\nClaim token: ${token}\nClaim rule: first-holds\nClaim takeover: a1` });
  const status = activeClaimStatus([takeover(3, 'later', 't3'), original, takeover(2, 'first', 't2')]);
  assert.equal(status.token, 't2');
  assert.equal(status.identity, 'first');
});

test('renewal racing takeover follows comment replay order', () => {
  const original = { id: 1, created_at: '2026-10-20T00:00:00Z', body: 'Log · claimed: a\nClaim token: a1\nClaim rule: first-holds\nClaim lease: ttl=30m escalate=20m' };
  const takeover = { id: 2, created_at: '2026-10-20T00:20:00Z', body: 'Log · claimed: b\nClaim token: b1\nClaim rule: first-holds\nClaim takeover: a1' };
  const renewalBefore = { id: 3, created_at: '2026-10-20T00:21:00Z', body: 'Log · renewed: progress\nClaim token: a1\nClaim identity: a' };
  assert.equal(activeClaimStatus([original, takeover, renewalBefore]).token, 'b1');
  const renewalFirst = { ...renewalBefore, created_at: '2026-10-20T00:19:00Z' };
  assert.equal(activeClaimStatus([original, renewalFirst, takeover]).token, 'a1', 'renewal moves the escalation point');
});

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
  // Takeovers written by helpers from before age-based takeovers were removed are unmarked and still count.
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

test('mergedPrForClaim: only a same-repo PR merged at or after the active claim opened counts', () => {
  const active = activeClaimStatus([{ body: 'Log · claimed: holder\nClaim token: t1', created_at: '2026-12-01T10:00:00Z' }]);
  const xref = (number, mergedAt, fullName, url = `https://github.com/acme/widgets/pull/${number}`) => ({
    event: 'cross-referenced',
    source: { issue: { number, repository: fullName ? { full_name: fullName } : undefined, pull_request: { merged_at: mergedAt, html_url: url } } },
  });
  const later = '2026-12-02T00:00:00Z';
  assert.equal(mergedPrForClaim([], active), null);
  assert.equal(mergedPrForClaim(null, active), null);
  assert.equal(mergedPrForClaim([xref(5, later, 'acme/widgets')], null), null);
  assert.equal(mergedPrForClaim([{ event: 'commented' }, xref(5, null, 'acme/widgets')], active), null, 'unmerged PR');
  assert.equal(mergedPrForClaim([xref(5, '2026-11-30T00:00:00Z', 'acme/widgets')], active), null, 'merged before claim');
  assert.deepEqual(mergedPrForClaim([xref(5, '2026-12-01T10:00:00Z', 'acme/widgets')], active), { number: 5, mergedAt: '2026-12-01T10:00:00Z' }, 'merged at claim time');
  assert.equal(mergedPrForClaim([xref(6, later, 'other/repo')], active, { repo: 'acme/widgets' }), null, 'other repo by full_name');
  assert.equal(mergedPrForClaim([xref(7, later, null, 'https://github.com/other/repo/pull/7')], active, { repo: 'acme/widgets' }), null, 'other repo by URL');
  assert.equal(mergedPrForClaim([xref(7, later, null, 'https://github.com/acme/widgets-extra/pull/7')], active, { repo: 'acme/widgets' }), null, 'repo name prefix is not a match');
  assert.equal(mergedPrForClaim([xref(7, later, null, 'not a url')], active, { repo: 'acme/widgets' }), null, 'unparseable URL');
  assert.deepEqual(mergedPrForClaim([xref(8, later, null)], active, { repo: 'acme/widgets' }), { number: 8, mergedAt: later }, 'URL fallback');
  assert.deepEqual(mergedPrForClaim([xref(8, later, 'Acme/Widgets')], active, { repo: 'acme/WIDGETS' }), { number: 8, mergedAt: later }, 'case-insensitive full_name');
  assert.deepEqual(mergedPrForClaim([xref(8, later, null, 'https://github.com/ACME/widgets/pull/8')], active, { repo: 'acme/widgets' }), { number: 8, mergedAt: later }, 'case-insensitive URL');
  const noRepoProof = { event: 'cross-referenced', source: { issue: { number: 9, pull_request: { merged_at: later } } } };
  assert.equal(mergedPrForClaim([noRepoProof], active, { repo: 'acme/widgets' }), null, 'fails closed without repo proof');
  assert.deepEqual(mergedPrForClaim([noRepoProof], active), { number: 9, mergedAt: later }, 'no repo filter');
  for (const number of [0, -1, 1.5, '9', undefined]) {
    assert.equal(mergedPrForClaim([xref(number, later, 'acme/widgets')], active), null, `invalid PR number ${number}`);
  }
  assert.equal(mergedPrForClaim([xref(5, 'not-a-date', 'acme/widgets')], active), null, 'invalid merged_at');
  for (const created_at of ['not-a-date', 12345, undefined]) {
    assert.equal(mergedPrForClaim([xref(5, later, 'acme/widgets')], { earliest: { created_at } }), null, `invalid claim time ${created_at}`);
  }
  assert.deepEqual(
    mergedPrForClaim([xref(6, later, 'other/repo'), xref(9, '2026-12-03T00:00:00Z', 'acme/widgets'), xref(10, '2026-12-04T00:00:00Z', 'acme/widgets')], active, { repo: 'acme/widgets' }),
    { number: 9, mergedAt: '2026-12-03T00:00:00Z' },
    'first qualifying event in timeline order',
  );
});
