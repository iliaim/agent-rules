import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readQueue } from './queue.mjs';

const repo = 'example/project';
const clock = () => new Date('2026-12-12T20:00:00Z');
const pickedUp = '2026-12-12T10:00:00Z';
const released = '2026-12-12T11:00:00Z';
const token = 'test-token-private';
const claimBody = `Log · claimed: tester\nClaim token: ${token}\nClaim rule: first-holds`;
const issueUrl = number => `https://github.com/${repo}/issues/${number}`;
const connection = (nodes, totalCount = nodes.length) => ({
  nodes, totalCount, pageInfo: { hasNextPage: totalCount > nodes.length, endCursor: totalCount > nodes.length ? 'page-2' : null },
});

function comment(number, id, body, createdAt = pickedUp) {
  return { __typename: 'IssueComment', fullDatabaseId: String(id), url: `${issueUrl(number)}#issuecomment-${id}`, body, createdAt };
}

function issue(number, changes = {}) {
  return {
    number, title: `Issue ${number}`, state: 'OPEN', body: '', createdAt: pickedUp,
    labels: connection([]), blockedBy: connection([]), history: connection([]),
    references: connection([]), comments: { totalCount: 0 }, ...changes,
  };
}

function history(number, nodes, changes) {
  return issue(number, { history: connection(nodes), comments: {
    totalCount: nodes.filter(event => event.__typename === 'IssueComment').length,
  }, ...changes });
}

function response(data) {
  return { status: 0, stdout: JSON.stringify({ data: { ...data, rateLimit: { cost: 1 } } }) };
}

function page(nodes, count = nodes.length) {
  return response({ repository: { nameWithOwner: repo, issues: connection(nodes, count) } });
}

function scan(gh) {
  return readQueue({ repo, gh, clock });
}

test('plain existing issues are adoptable without setup, while eligibility and custody remain separate', () => {
  const grant = comment(2, 5000000001, `${claimBody}\nClaim lease: ttl=60m escalate=20m`);
  const handoffGrant = comment(4, 5000000002, claimBody);
  const handoff = comment(4, 5000000003,
    `Log · handoff: left\nClaim token: ${token}\nClaim identity: tester\nNext state: waiting until 2026-12-13`, released);
  const protectedGrant = comment(5, 5000000004,
    `${claimBody}\nClaim custody: release-only\nClaim activity: ttl=60m escalate=20m`);
  const renewedGrant = comment(6, 5000000005, claimBody, pickedUp);
  const renewal = comment(6, 5000000006, `Log · renew: still working\nClaim token: ${token}\nClaim identity: tester`, released);
  const snapshot = scan(args => {
    assert.deepEqual(args.slice(0, 2), ['api', 'graphql']);
    return page([
      issue(1),
      history(2, [grant]),
      issue(3, { labels: connection([{ name: 'needs:owner' }]) }),
      history(4, [handoffGrant, handoff]),
      history(5, [protectedGrant]),
      history(6, [renewedGrant, renewal]),
    ]);
  });
  assert.equal(snapshot.coverage, 'complete');
  assert.equal(snapshot.open, 6);
  assert.equal(snapshot.ready, 1);
  const [ready, expired, owner, waiting, protectedClaim, renewed] = snapshot.rows;
  assert.equal(ready.ready, true);
  assert.equal(ready.startedBefore, false);
  assert.equal(expired.eligibility.eligible, true);
  assert.equal(expired.claimStatus, 'lease-expired');
  assert.equal(expired.ready, false);
  assert.equal(expired.active.claimUrl, grant.url);
  assert.equal(owner.eligibility.eligible, false);
  assert.equal(owner.ready, false);
  assert.deepEqual(waiting.lastRelease, { at: released, url: handoff.url, claimedAt: pickedUp, claimUrl: handoffGrant.url });
  assert.equal(waiting.commentWait.due, false);
  assert.equal(waiting.custody, 'unclaimed');
  assert.equal(waiting.ready, false);
  assert.equal(protectedClaim.custody, 'release-only');
  assert.equal(protectedClaim.ready, false);
  assert.equal(renewed.active.lastActivityAt, new Date(released).toISOString());
  assert.equal(renewed.active.lastActivityUrl, renewal.url);
  assert.equal(renewed.active.claimedAt, pickedUp);
  assert(!JSON.stringify(snapshot).includes(token));
});

test('an unbacked dependency is advisory and a later state or a new open period supersedes it', () => {
  const native = connection([{ number: 42, state: 'OPEN', repository: { nameWithOwner: repo } }]);
  const wait = number => comment(number, 100 + number, 'Log · state: waiting for recovery\nNext state: waiting #42');
  const snapshot = scan(() => page([
    history(1, [wait(1)]),
    history(2, [wait(2)], { blockedBy: native }),
    history(3, [wait(3), comment(3, 300, 'Next state: ready', released)]),
    history(4, [wait(4), comment(4, 400, 'Log · handoff: left', released)]),
    history(5, [wait(5), { __typename: 'ReopenedEvent', id: 'reopen-5', createdAt: released }]),
    history(6, [comment(6, 600, 'Log · handoff: left\nUnverified dependency wait: #42')]),
    history(7, [wait(7)], { blockedBy: null }),
    history(9, [wait(9)], { blockedBy: connection([{ number: 42, state: 'OPEN', repository: { nameWithOwner: 'example/other' } }]) }),
    history(8, [wait(8)], { body: '<!-- track-work:wait\nreason: recovery\nresolution: complete\ndependency: 42\n-->' }),
    issue(42)
  ]));
  const [missing, backed, superseded, plainHandoff, reopened, diagnostic, unknown, foreignBlocker, bodyBacked] = snapshot.rows;
  assert.deepEqual(missing.dependencyWaitDiscrepancy, { dependency: 42, url: wait(1).url, backing: 'missing', repair: `link 1 --blocked-by 42 --repo ${repo}` });
  assert.equal(missing.ready, true);
  assert.equal(backed.ready, false);
  for (const row of [backed, superseded, plainHandoff, reopened, bodyBacked]) assert.equal(row.dependencyWaitDiscrepancy, null);
  assert.equal(diagnostic.dependencyWaitDiscrepancy.backing, 'missing');
  assert.equal(unknown.dependencyWaitDiscrepancy.backing, 'unknown');
  assert.equal(foreignBlocker.dependencyWaitDiscrepancy.backing, 'missing');
});

test('overflow falls back to ordered REST evidence and distinguishes previous-open custody from prior start', () => {
  const previousClaim = comment(1, 5000000001, claimBody);
  const newerClaim = comment(2, 5000000002, claimBody, released);
  const reopened = { __typename: 'ReopenedEvent', id: 'reopen-1', createdAt: released };
  const calls = [];
  const snapshot = scan(args => {
    calls.push(args);
    if (args[1] === 'graphql' && calls.length === 1) return page([
      issue(1, { history: connection([previousClaim], 2), comments: { totalCount: 1 } }),
      history(2, [reopened, newerClaim]),
    ]);
    if (args[1] === 'graphql') return { status: 1 };
    const event = args[1].endsWith('/1/timeline') ? previousClaim : newerClaim;
    const recorded = { event: 'commented', id: Number(event.fullDatabaseId), body: event.body, created_at: event.createdAt, html_url: event.url };
    const reopen = { event: 'reopened', created_at: released };
    return { status: 0, stdout: JSON.stringify(event === previousClaim ? [recorded, reopen] : [reopen, recorded]) };
  });
  assert.equal(snapshot.coverage, 'complete');
  assert.equal(snapshot.rows[0].ready, true);
  assert.equal(snapshot.rows[0].startedBefore, true);
  assert.equal(snapshot.rows[1].ready, false);
  assert.equal(snapshot.rows[1].active.claimUrl, newerClaim.url);
  assert.equal(snapshot.requests.restPaginatedInvocations, 2);
  assert(calls.slice(2).every(args => args.at(-1) === '--paginate'));
});

test('body-only dependencies batch closed targets and reject uncertain and foreign native dependencies', () => {
  const calls = [];
  const held = issue(2, { body: 'Waiting: Needs: #1' });
  const external = issue(3, { body: 'Waiting: Needs: #42' });
  const bad = issue(4, { blockedBy: connection([{ number: 99, state: 'CLOSED', repository: { nameWithOwner: 'other/project' } }]) });
  const unknown = issue(5, { history: connection([], 1), comments: { totalCount: 1 } });
  const snapshot = scan(args => {
    calls.push(args);
    if (args[1] !== 'graphql' || args.some(arg => arg.startsWith('c5='))) return { status: 1 };
    return calls.length === 1 ? page([issue(1), held, external, bad, unknown])
      : response({ repository: { nameWithOwner: repo, n42: { number: 42, state: 'CLOSED' } } });
  });
  assert.equal(snapshot.coverage, 'partial');
  assert.equal(snapshot.ready, 2);
  assert.equal(snapshot.rows[1].ready, false);
  assert.equal(snapshot.rows[2].ready, true);
  assert.equal(snapshot.rows[3].ready, null);
  assert.equal(snapshot.rows[4].ready, null);
  assert.equal(snapshot.unknown, 2);
  assert.equal(snapshot.requests.graphqlRequests, 3);
});

test('positive merged PR evidence is retained without exposing incomplete history as unclaimed', () => {
  const source = { __typename: 'PullRequest', number: 40, mergedAt: pickedUp, repository: { nameWithOwner: repo } };
  const snapshot = scan(args => args[1] === 'graphql' ? page([
    issue(1, { history: connection([], 1), comments: { totalCount: 1 }, references: connection([{ source }], 3) }),
    issue(2, { references: connection([null]) }),
  ]) : { status: 1 });
  assert.equal(snapshot.coverage, 'partial');
  assert.equal(snapshot.rows[0].ready, null);
  assert.equal(snapshot.rows[0].startedBefore, true);
  assert.equal(snapshot.rows[1].startedBefore, null);
});

test('explicit scope batches exact IDs and reuses the default claim and dependency decisions', () => {
  const grant = comment(2, 5000000001, claimBody);
  const dependencyBody = '<!-- track-work:wait\nreason: recovery\nresolution: complete\ndependency: 42\n-->';
  const rows = [
    issue(1, { body: dependencyBody }),
    history(2, [grant]),
    ...Array.from({ length: 24 }, (_, index) => issue(index + 3)),
  ].map(row => ({ ...row, id: `I_${row.number}`, repository: { nameWithOwner: repo } }));
  const scope = rows.map(({ id, number }) => ({ id, number }));
  for (const state of ['OPEN', 'CLOSED']) {
    const calls = [];
    const snapshot = readQueue({ repo, scope, clock, gh(args) {
      const query = args.find(arg => arg.startsWith('query='));
      assert.doesNotMatch(query, /issues\(states:/);
      if (query.includes('nodes(ids:')) {
        const ids = args.filter(arg => arg.startsWith('ids[]=')).map(arg => arg.slice(6));
        calls.push(ids);
        return response({ nodes: rows.filter(row => ids.includes(row.id)).reverse() });
      }
      assert.match(query, /n42: issue/);
      return response({ repository: { nameWithOwner: repo, n42: { number: 42, state } } });
    } });
    assert.deepEqual(calls.map(ids => ids.length), [25, 1]);
    const full = scan(args => {
      if (args.some(arg => arg.includes('issues(states:'))) {
        if (!args.includes('endCursor=page-2')) return page(rows.slice(0, 25), rows.length);
        const final = { ...connection(rows.slice(25)), totalCount: rows.length };
        return response({ repository: { nameWithOwner: repo, issues: final } });
      }
      return response({ repository: { nameWithOwner: repo, n42: { number: 42, state } } });
    });
    assert.equal(snapshot.coverage, 'complete');
    assert.equal(snapshot.open, 26);
    assert.deepEqual(snapshot.rows, full.rows);
    assert.equal(snapshot.rows[0].ready, state === 'CLOSED');
    assert.equal(snapshot.rows[1].custody, 'held');
  }
});

test('explicit scope rejects partial or misidentified GitHub results and accepts a known empty scope', () => {
  const row = { ...issue(1), id: 'I_1', repository: { nameWithOwner: repo } };
  const scope = [{ id: row.id, number: row.number }];
  const noReads = () => { assert.fail('no GitHub call expected'); };
  assert.equal(readQueue({ repo, scope: [], clock, gh: noReads }).coverage, 'complete');
  for (const invalid of [null, [{ id: '', number: 1 }], [...scope, ...scope], [...scope, { id: 'I_1', number: 2 }]]) {
    assert.equal(readQueue({ repo, scope: invalid, clock, gh: noReads }).coverage, 'population-unknown');
  }
  for (const nodes of [[], [null], [row, row], [{ ...row, id: 'I_2' }], [{ ...row, number: 2 }],
    [{ ...row, state: 'CLOSED' }], [{ ...row, repository: { nameWithOwner: 'example/elsewhere' } }]]) {
    const snapshot = readQueue({ repo, scope, clock, gh: () => response({ nodes }) });
    assert.equal(snapshot.coverage, 'population-unknown');
    assert.deepEqual(snapshot.rows, []);
  }
});

test('duplicate, failed, drifting, or short population traversal yields no candidate list', () => {
  for (const followup of [page([issue(1)], 2), { status: 1 }, page([issue(2), issue(3)], 3), page([], 2)]) {
    let calls = 0;
    const snapshot = scan(() => calls++ === 0 ? page([issue(1)], 2) : followup);
    assert.equal(snapshot.coverage, 'population-unknown');
    assert.equal(snapshot.open, null);
    assert.deepEqual(snapshot.rows, []);
  }
});

test('REST fallback cannot erase a known reopen', () => {
  const grant = comment(1, 5000000001, claimBody, released);
  const reopened = { __typename: 'ReopenedEvent', id: 'reopen-1', createdAt: released };
  const snapshot = scan(args => args[1] === 'graphql' ? page([history(1, [reopened, grant])])
    : { status: 0, stdout: JSON.stringify([{
      event: 'commented', id: Number(grant.fullDatabaseId), body: grant.body, created_at: grant.createdAt, html_url: grant.url,
    }]) });
  assert.equal(snapshot.coverage, 'partial');
  assert.equal(snapshot.rows[0].custody, 'unknown');
  assert.equal(snapshot.rows[0].ready, null);
});

test('the installed skill launches through a symlink', () => {
  const root = mkdtempSync(join(tmpdir(), 'track-work-queue-cli-'));
  try {
    const installed = join(root, 'scripts');
    symlinkSync(fileURLToPath(new URL('.', import.meta.url)), installed, 'dir');
    const result = spawnSync(process.execPath, [join(installed, 'queue.mjs')], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Usage: node queue.mjs/);
  } finally {
    rmSync(root, { recursive: true });
  }
});

test('batched history continuation resolves long issues without REST fan-out', () => {
  const grants = [1, 2].map(number => comment(number, 5000000000 + number, claimBody));
  const calls = [];
  const snapshot = scan(args => {
    calls.push(args);
    assert.equal(args[1], 'graphql');
    if (calls.length === 1) return page(grants.map((grant, index) => issue(index + 1, {
      history: connection([grant], 2), comments: { totalCount: 2 },
    })));
    return response({ repository: { nameWithOwner: repo, ...Object.fromEntries(grants.map((grant, index) => {
      const number = index + 1;
      assert(args.includes(`c${number}=page-2`));
      return [`n${number}`, { number, state: 'OPEN', history: connection([comment(number, 10 + number, 'Progress', released)], 2) }];
    }).map(([key, row]) => [key, { ...row, history: { ...row.history, pageInfo: { hasNextPage: false } } }])) } });
  });
  assert.equal(snapshot.coverage, 'complete');
  assert.equal(snapshot.ready, 0);
  assert.equal(snapshot.requests.restPaginatedInvocations, 0);
  assert.equal(snapshot.requests.graphqlRequests, 2);
});

test('a duplicated reopen on a continuation cannot establish complete custody', () => {
  const reopen = { __typename: 'ReopenedEvent', id: 'reopen-1', createdAt: released };
  let calls = 0;
  const snapshot = scan(args => {
    calls++;
    if (args[1] !== 'graphql') return { status: 1 };
    if (calls === 1) return page([issue(1, { history: connection([reopen], 2) })]);
    return response({ repository: { nameWithOwner: repo, n1: { number: 1, state: 'OPEN',
      history: { ...connection([reopen], 2), pageInfo: { hasNextPage: false } },
    } } });
  });
  assert.equal(snapshot.coverage, 'partial');
  assert.equal(snapshot.rows[0].custody, 'unknown');
  assert.equal(snapshot.rows[0].ready, null);
  assert.equal(snapshot.requests.restPaginatedInvocations, 1);
});

test('automation-title prefixes leave matching issues out of the queue, as claims and backlog do', () => {
  const staleGrant = comment(2, 5000000101, claimBody);
  const open = () => page([issue(1), history(2, [staleGrant], { title: '[run-log] nightly sync' }), issue(3, { title: 'Fix [run-log] parser' })]);

  const skipped = readQueue({ repo, gh: open, clock, settings: { automationTitlePrefixes: ['[run-log]'], invalid: false } });
  assert.equal(skipped.coverage, 'complete');
  assert.equal(skipped.open, 2);
  assert.deepEqual(skipped.rows.map(row => row.number), [1, 3]);
  assert.equal(skipped.rows[1].ready, true);

  for (const settings of [undefined, { automationTitlePrefixes: [], invalid: false }]) {
    const plain = readQueue({ repo, gh: open, clock, settings });
    assert.equal(plain.open, 3);
    assert.deepEqual(plain.rows.map(row => row.number), [1, 2, 3]);
    assert.equal(plain.rows[1].custody, 'held');
    assert.equal(plain.rows[1].ready, false);
    assert.deepEqual(plain.rows[2], skipped.rows[1]);
  }

});

test('invalid or malformed settings fail closed before any GitHub request', () => {
  for (const settings of [
    { automationTitlePrefixes: [], invalid: true }, null, {}, { automationTitlePrefixes: '[run-log]' },
    { automationTitlePrefixes: [''] }, { automationTitlePrefixes: [7] },
  ]) {
    for (const scope of [undefined, [{ id: 'I_1', number: 1 }]]) {
      const snapshot = readQueue({ repo, clock, scope, settings, gh: () => assert.fail('no request expected') });
      assert.equal(snapshot.coverage, 'population-unknown');
      assert.equal(snapshot.open, null);
      assert.deepEqual(snapshot.rows, []);
      assert.equal(snapshot.requests.graphqlRequests, 0);
    }
  }
});

test('an excluded automation issue triggers no history continuation or wait-target lookup', () => {
  const calls = [];
  const longHistory = { ...connection([comment(1, 5000000201, claimBody)], 150), pageInfo: { hasNextPage: true, endCursor: 'more' } };
  const snapshot = readQueue({ repo, clock, settings: { automationTitlePrefixes: ['[run-log]'], invalid: false }, gh: args => {
    calls.push(args);
    return page([
      issue(1, { title: '[run-log] nightly', body: 'Waiting: Needs: #99', history: longHistory, comments: { totalCount: 150 } }),
      issue(2),
    ]);
  } });
  assert.equal(calls.length, 1);
  assert.equal(snapshot.requests.restPaginatedInvocations, 0);
  assert.equal(snapshot.coverage, 'complete');
  assert.deepEqual(snapshot.rows.map(row => row.number), [2]);
});

test('an excluded automation issue still resolves as a wait target without an extra lookup', () => {
  const calls = [];
  const snapshot = readQueue({ repo, clock, settings: { automationTitlePrefixes: ['[run-log]'], invalid: false }, gh: args => {
    calls.push(args);
    return page([issue(1, { title: '[run-log] nightly' }), issue(2, { body: 'Waiting: Needs: #1' })]);
  } });
  assert.equal(calls.length, 1);
  assert.deepEqual(snapshot.rows.map(row => row.number), [2]);
  assert.equal(snapshot.rows[0].eligibility.eligible, false);
  assert.equal(snapshot.coverage, 'complete');
});

test('the CLI applies prefixes only from the target checkout and exits 6 on invalid settings', () => {
  const root = mkdtempSync(join(tmpdir(), 'track-work-queue-settings-'));
  try {
    const checkout = join(root, 'checkout');
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(join(checkout, '.github'), { recursive: true });
    mkdirSync(elsewhere);
    const git = args => assert.equal(spawnSync('git', args, { cwd: checkout }).status, 0);
    git(['init', '-q']);
    git(['remote', 'add', 'origin', `https://github.com/${repo}.git`]);
    const fixture = join(root, 'page.json');
    writeFileSync(fixture, page([issue(1, { title: '[run-log] nightly' }), issue(2)]).stdout);
    const fakeGh = join(root, 'gh');
    writeFileSync(fakeGh, `#!/bin/sh\ncat '${fixture}'\n`);
    chmodSync(fakeGh, 0o755);
    const script = fileURLToPath(new URL('./queue.mjs', import.meta.url));
    const run = cwd => spawnSync(process.execPath, [script, '--repo', repo],
      { cwd, encoding: 'utf8', env: { ...process.env, TRACK_WORK_GH: fakeGh } });
    const numbers = result => JSON.parse(result.stdout).rows.map(row => row.number);
    const settingsFile = join(checkout, '.github', 'track-work.json');

    writeFileSync(settingsFile, JSON.stringify({ automationTitlePrefixes: ['[run-log]'] }));
    const matching = run(checkout);
    assert.equal(matching.status, 0);
    assert.deepEqual(numbers(matching), [2]);

    const mismatched = run(elsewhere);
    assert.equal(mismatched.status, 0);
    assert.deepEqual(numbers(mismatched), [1, 2]);

    writeFileSync(settingsFile, JSON.stringify({ automationTitlePrefixes: [''] }));
    const invalid = run(checkout);
    assert.equal(invalid.status, 6);
    assert.equal(JSON.parse(invalid.stdout).coverage, 'population-unknown');
    assert.equal(JSON.parse(invalid.stdout).requests.graphqlRequests, 0);
    assert.match(invalid.stderr, /track-work settings are incomplete/);
  } finally {
    rmSync(root, { recursive: true });
  }
});
